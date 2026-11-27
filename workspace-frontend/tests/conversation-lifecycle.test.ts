import { expect, test } from "bun:test"
import { createConversationLifecycle } from "../src/ui/conversation_lifecycle.js"
import type { DesktopRequest, Result } from "@hh/desktop-protocol/types"
import type { Activity } from "@hh/chat-client/types"
import { error } from "@hh/desktop-protocol"

const running = (conversationId: string, sendId = conversationId + "-send"): Activity => ({
  conversationId, sendId, status: "running", startedAtMs: 100, prompt: "test",
})
const ok = (value: unknown) => ({ value, error: null }) as Result
const failed = (cause: ReturnType<typeof error>) => ({ value: null, error: cause }) as Result
function fixture() {
  const calls: DesktopRequest[] = [], terminals: unknown[][] = [], errors: unknown[] = []
  let respond: (request: DesktopRequest) => Promise<Result> = async () => ok([])
  const owner = createConversationLifecycle({
    request(request) { calls.push(request); return respond(request) },
    sendOwner: { terminal(...args) { terminals.push(args) }, recoverOrphans() {}, forgetConversation() {} },
    receive(receipt): void { owner.observe(receipt) },
    error, report(cause) { errors.push(cause) }, recovered() {},
  })
  owner.reconcile([], owner.fence())
  return { owner, calls, terminals, errors, reply(fn: typeof respond) { respond = fn } }
}
const send = (conversationId: string, id: string) => ({
  method: "send", input: { conversationId, id, text: "test" },
}) as DesktopRequest
const rustOrigin = { occurrenceId: "root:occurrence-1", timestampMs: 101, phase: "native",
  trigger: "execution_failure", operation: "cancel_session", activity: "request", activeRequestId: "native-1" } as const
const rustFailure = error("cancel_session", "original failure")

test("one complete inventory withdraws stale running state for all conversations, not terminal proof", () => {
  const { owner, terminals } = fixture()
  for (const id of ["a", "b", "c"]) owner.observe(running(id))
  let notifications = 0
  owner.subscribe(() => notifications++)
  owner.reconcile([running("b")], owner.fence())
  expect(["a", "b", "c"].map(owner.isRunning)).toEqual([false, true, false])
  expect(owner.unconfirmed("a")).toBe(true)
  expect(owner.canSubmit("a")).toBe(true)
  expect(terminals).toEqual([])
  expect(notifications).toBe(1)
})

test("HTTP Send failure drops optimistic busy, fences admission until fresh inventory, preserves original error", async () => {
  const f = fixture()
  let finish!: (result: Result) => void
  const cause = error("send", "admission failed")
  f.reply(request => request.method === "send" ? Promise.resolve(failed(cause))
    : new Promise(resolve => { finish = resolve }))
  f.owner.beginPending("a", "s")
  expect(f.owner.isBusy("a")).toBe(true)
  await expect(f.owner.request(send("a", "s"))).rejects.toEqual(cause)
  expect(f.owner.isBusy("a")).toBe(false)
  expect(f.owner.unconfirmed("a")).toBe(true)
  expect(f.owner.canSubmit("a")).toBe(false)
  expect(f.calls.map(r => r.method)).toEqual(["send", "activity_snapshot"])
  f.owner.submissionFailed("a", "s")
  finish(ok([]))
  await Promise.resolve(); await Promise.resolve()
  expect(f.owner.canSubmit("a")).toBe(true)
  expect(f.terminals).toEqual([])
})

test("correlated pre-admission rejection is terminal, while successful ACK waits for inventory", async () => {
  const f = fixture()
  f.owner.beginPending("a", "s")
  f.reply(async () => ok({ accepted: false, sendId: "s" }))
  await f.owner.request(send("a", "s"))
  expect(f.owner.isBusy("a")).toBe(false)
  expect(f.terminals).toEqual([["a", "s", "failed", true]])
  f.owner.observe(running("a", "s"))
  expect(f.owner.isRunning("a")).toBe(false)
  f.owner.beginPending("b", "new")
  f.reply(async r => ok(r.method === "send" ? { accepted: true, sendId: "new" } : [running("b", "new")]))
  await f.owner.request(send("b", "new"))
  expect(f.owner.running("b")?.sendId).toBe("new")
  expect(f.calls.map(r => r.method)).toEqual(["send", "send", "activity_snapshot"])
})

test("late snapshot cannot remove newer SSE activity or revive a terminal Send", () => {
  const { owner, terminals } = fixture()
  const old = running("a")
  owner.observe(old)
  const fence = owner.fence()
  owner.observe({ ...old, status: "completed" })
  owner.observe(running("b"))
  owner.reconcile([old], fence)
  expect(owner.isRunning("a")).toBe(false)
  expect(owner.isRunning("b")).toBe(true)
  expect(terminals).toEqual([["a", old.sendId, "completed", false]])
})

test("disconnect invalidates in-flight reads and masks all activity until reconnect reconciles", async () => {
  const f = fixture()
  f.owner.observe(running("a"))
  const old = f.owner.fence()
  f.owner.connectionLost()
  f.owner.reconcile([running("a")], old)
  expect(f.owner.isBusy("a")).toBe(false)
  expect(f.owner.canSubmit("a")).toBe(false)
  await f.owner.refresh()
  expect(f.owner.available()).toBe(false)
  f.reply(async () => ok([running("a")]))
  await f.owner.connectionRestored()
  expect(f.owner.isRunning("a")).toBe(true)
  expect(f.terminals).toEqual([])
})

test("invalid inventory is atomic; a failed refresh stops stale active projection", async () => {
  const f = fixture()
  f.owner.observe(running("a"))
  expect(() => f.owner.reconcile([running("b"), running("b")], f.owner.fence())).toThrow()
  expect(f.owner.isRunning("a")).toBe(true)
  expect(f.owner.isRunning("b")).toBe(false)
  const cause = error("activity_snapshot", "unreachable")
  f.reply(async () => failed(cause))
  await f.owner.refresh()
  expect(f.owner.available()).toBe(false)
  expect(f.owner.isBusy("a")).toBe(false)
  expect(f.errors).toEqual([cause])
  expect(f.terminals).toEqual([])
})

test("a snapshot does not clear a local Send before its admission request settles", () => {
  const { owner } = fixture()
  const rollback = owner.beginPending("a", "s")
  owner.reconcile([], owner.fence())
  expect(owner.isBusy("a")).toBe(true)
  rollback()
  expect(owner.isBusy("a")).toBe(false)
  expect(owner.canSubmit("a")).toBe(true)
})

test("draft submission failures release only proven local attempts", () => {
  const { owner } = fixture()
  expect(owner.beginDraft("draft")).toBe(true)
  expect(owner.draftPending("draft")).toBe(true)
  owner.finishDraft("draft")
  expect(owner.canSubmitDraft("draft")).toBe(true)
  expect(owner.beginDraft("draft")).toBe(true)
  owner.finishDraft("draft", true)
  expect(owner.draftPending("draft")).toBe(false)
  expect(owner.canSubmitDraft("draft")).toBe(false)
})

test("all terminal evidence stops only its correlated UI Send, without settling the ledger", () => {
  const markers = [
    ...["native_eof", "send_finished"].map(kind => ({ kind })),
    { kind: "workspace_send_failed", occurrenceId: "chat:failure", error: rustFailure },
    { ...rustOrigin, kind: "send_aborted", error: rustFailure },
    { ...rustOrigin, kind: "native_process_exited", processId: 123, exitCode: 1, error: rustFailure },
    ...["native_cancel_receipt", "no_native_session"].map(proof => ({ ...rustOrigin, kind: "send_cancel_confirmed", cancelId: "root:cancel-1", proof, stage: "settlement" })),
    ...["session_finished", "session_failed", "failed", "cancel_finished"].map(type => ({ event: { source: "sessions_v2", type } })),
    { event: { source: "session_runtime", type: "runtime_failed" } },
    ...["close", "cancel_session"].map(command => ({ event: { source: "session_runtime", type: "command_finished", data: { command, state: "closed" } } })),
  ]
  for (const marker of markers) {
    const f = fixture(), a = running("a", "s"), b = running("b", "s")
    f.owner.observe(a); f.owner.observe(b)
    const frame = { type: "send_lifecycle", conversationId: "a", sendId: "s", ...marker }
    f.owner.observeLifecycle(frame)
    expect(f.owner.isRunning("a")).toBe(false)
    expect(f.owner.isSendLive("a", "s")).toBe(false)
    expect(f.owner.presentationEnded("a")).toBe(true)
    expect(f.owner.canSubmit("a")).toBe(false)
    expect(f.owner.isRunning("b")).toBe(true)
    expect(f.terminals).toEqual([])
    f.owner.observe(a) // stale running SSE / snapshot must not resurrect UI
    f.owner.observeLifecycle(frame)
    expect(f.owner.isRunning("a")).toBe(false)
    f.owner.observe({ ...a, status: "completed" })
    expect(f.owner.canSubmit("a")).toBe(true)
    expect(f.terminals).toEqual([["a", "s", "completed", false]])
    f.owner.beginPending("a", "new")
    expect(f.owner.isSendLive("a", "new")).toBe(true)
    expect(f.owner.presentationEnded("a")).toBe(false)
    f.owner.observeLifecycle(frame)
    expect(f.owner.isSendLive("a", "new")).toBe(true)
  }
})

test("request, provider, compaction, tool, command rejection and cancel failure are not Send terminal evidence", () => {
  const f = fixture()
  f.owner.observe(running("a", "s"))
  for (const [source, types] of Object.entries({
    sessions_v2: ["request_finished", "request_failed", "tool_failed", "summary_finished", "cancel_failed", "cancel_started"],
    provider: ["finished", "failed", "http_error"],
    session_runtime: ["protocol_error", "command_failed", "command_finished", "ready"],
  })) for (const type of types) {
    f.owner.observeLifecycle({ conversationId: "a", sendId: "s", event: { source, type, data: { command: "request_status", state: "request" } } })
    expect(f.owner.isRunning("a")).toBe(true)
  }
  expect(f.terminals).toEqual([])
})

test("Rust cancellation request and failure remain live until correlated confirmation or abort", () => {
  const f = fixture(), a = running("a", "s"), b = running("b", "s")
  f.owner.observe(a); f.owner.observe(b)
  const identity = { ...rustOrigin, type: "send_lifecycle", conversationId: "a", sendId: "s", requestId: "request-1", cancelId: "root:cancel-1" } as const
  const requested = { ...identity, kind: "send_cancel_requested" } as const
  const failed = { ...identity, kind: "send_cancel_failed", stage: "submission", occurrenceId: "root:failure-1", timestampMs: 102, error: rustFailure } as const
  const settledFailure = { ...failed, stage: "settlement", occurrenceId: "root:failure-2", timestampMs: 103 } as const
  for (const frame of [requested, failed, settledFailure, failed, requested]) {
    f.owner.observeLifecycle(frame)
    expect(f.owner.isSendLive("a", "s")).toBe(true)
    expect(f.owner.isRunning("a")).toBe(true)
  }
  expect(f.owner.cancellation("a", "s")).toEqual(settledFailure)
  expect(f.owner.cancellation("b", "s")).toBeUndefined()
  const confirmation = { ...identity, kind: "send_cancel_confirmed", proof: "native_cancel_receipt", stage: "settlement", occurrenceId: "root:confirmed", timestampMs: 104 } as const
  f.owner.observeLifecycle({ ...confirmation, sendId: "old" })
  expect(f.owner.isSendLive("a", "s")).toBe(true)
  for (const malformed of [{ cancelId: undefined }, { occurrenceId: "" }, { proof: undefined }, { proof: "http_ok" }, { trigger: "" }, { requestId: 0 }, { timestampMs: -1 }, { activity: "" }, { activeRequestId: "" }, { stage: "" }]) {
    expect(() => f.owner.observeLifecycle({ ...confirmation, ...malformed })).toThrow()
    expect(f.owner.isSendLive("a", "s")).toBe(true)
  }
  f.owner.observeLifecycle(confirmation)
  f.owner.observeLifecycle(settledFailure)
  expect(f.owner.cancellation("a", "s")).toEqual(confirmation)
  expect(f.owner.isSendLive("a", "s")).toBe(false)
  expect(f.owner.isSendLive("b", "s")).toBe(true)
  expect(f.owner.canSubmit("a")).toBe(false)
  expect(f.terminals).toEqual([])
  f.owner.reconcile([a, b], f.owner.fence())
  expect(f.owner.isSendLive("a", "s")).toBe(false)
  f.owner.observe({ ...a, status: "failed" })
  expect(f.owner.cancellation("a", "s")).toBeUndefined()
  expect(f.owner.canSubmit("a")).toBe(true)
  expect(f.terminals).toEqual([["a", "s", "failed", false]])
})

test("cancellation snapshot restores exact metadata and terminal presentation atomically", () => {
  const f = fixture(), a = running("a", "s"), b = running("b", "s")
  const cancel = { ...rustOrigin, type: "send_lifecycle", conversationId: "a", sendId: "s", cancelId: "root:cancel-1", kind: "send_cancel_requested" } as const
  f.owner.reconcile([{ ...a, cancelLifecycle: cancel }, b], f.owner.fence())
  expect(f.owner.cancellation("a", "s")).toEqual(cancel)
  expect(f.owner.isRunning("a")).toBe(true)
  const confirmed = { ...cancel, kind: "send_cancel_confirmed", stage: "settlement", proof: "native_cancel_receipt", occurrenceId: "root:confirmed", timestampMs: 102 } as const
  expect(() => f.owner.reconcile([{ ...a, cancelLifecycle: confirmed }, { ...b, cancelLifecycle: confirmed }], f.owner.fence())).toThrow()
  expect(f.owner.isRunning("a")).toBe(true)
  f.owner.reconcile([{ ...a, cancelLifecycle: confirmed }, b], f.owner.fence())
  expect(f.owner.cancellation("a", "s")).toEqual(confirmed)
  expect(f.owner.isRunning("a")).toBe(false)
  expect(f.owner.isRunning("b")).toBe(true)
  expect(f.owner.canSubmit("a")).toBe(false)
  expect(f.terminals).toEqual([])
  f.owner.reconcile([{ ...a, cancelLifecycle: cancel }, b], f.owner.fence())
  expect(f.owner.cancellation("a", "s")).toEqual(confirmed)
  expect(f.owner.isRunning("a")).toBe(false)
  f.owner.observe({ ...a, status: "completed" })
  expect(f.owner.cancellation("a", "s")).toBeUndefined()
  expect(f.owner.canSubmit("a")).toBe(true)
})

test("terminal evidence before running or after reconnect cannot resurrect presentation", () => {
  const f = fixture(), receipt = running("a", "s")
  f.owner.observeLifecycle({ ...rustOrigin, kind: "native_process_exited", conversationId: "a", sendId: "s", processId: 123, exitCode: null, error: rustFailure })
  f.owner.observe(receipt)
  expect(f.owner.isRunning("a")).toBe(false)
  const restored = fixture()
  restored.owner.reconcile([{ ...receipt, presentationEnded: true }], restored.owner.fence())
  expect(restored.owner.isRunning("a")).toBe(false)
  expect(restored.owner.canSubmit("a")).toBe(false)
  expect(restored.terminals).toEqual([])
})

test("normal completion keeps finalizing until durable receipt; abnormal termination cannot revive it", () => {
  const f = fixture(), receipt = running("a", "s")
  f.owner.observe(receipt)
  const finished = { conversationId: "a", sendId: "s", event: { source: "sessions_v2", type: "session_finished" } }
  f.owner.observeLifecycle(finished)
  expect(f.owner.isSendLive("a", "s")).toBe(false)
  expect(f.owner.finalizingSend("a")).toEqual({ sendId: "s", startedAtMs: receipt.startedAtMs })
  const eof = { conversationId: "a", sendId: "s", kind: "native_eof", sendStartedAtMs: 100, sessionEndedAtMs: 4000 }
  f.owner.observeLifecycle(eof)
  expect(f.owner.finalizingSend("a")).toEqual({ sendId: "s", startedAtMs: 100, endedAtMs: 4000 })
  f.owner.observe(receipt)
  expect(f.owner.finalizingSend("a")?.endedAtMs).toBe(4000)
  expect(f.owner.finalizingSend("b")).toBeUndefined()
  f.owner.observeLifecycle({ ...eof, kind: "send_finished", status: "completed" })
  expect(f.owner.finalizingSend("a")?.endedAtMs).toBe(4000)
  f.owner.observe({ ...receipt, status: "completed" })
  expect(f.owner.finalizingSend("a")).toBeUndefined()
  const restored = fixture()
  restored.owner.observe({ ...receipt, presentationEnded: true, finalizing: { startedAtMs: 100, endedAtMs: 4000 } })
  expect(restored.owner.finalizingSend("a")?.endedAtMs).toBe(4000)
  restored.owner.observeLifecycle({ ...rustOrigin, conversationId: "a", sendId: "s", kind: "send_aborted", error: rustFailure })
  restored.owner.observeLifecycle(eof)
  expect(restored.owner.finalizingSend("a")).toBeUndefined()
  expect(restored.owner.canSubmit("a")).toBe(false)
})

test("local Send HTTP failure after a running receipt stops live UI without claiming durable failure", async () => {
  const f = fixture(), receipt = running("a", "s")
  f.owner.observe(receipt)
  f.owner.observe(running("b"))
  const cause = error("send", "response lost")
  f.reply(async request => request.method === "send" ? failed(cause) : ok([receipt, running("b")]))
  await expect(f.owner.request(send("a", "s"))).rejects.toEqual(cause)
  expect(f.owner.isRunning("a")).toBe(false)
  expect(f.owner.canSubmit("a")).toBe(false)
  expect(f.owner.isRunning("b")).toBe(true)
  expect(f.terminals).toEqual([])
  f.owner.observe({ ...receipt, status: "failed" })
  expect(f.owner.canSubmit("a")).toBe(true)
  expect(f.terminals).toEqual([["a", "s", "failed", false]])
})
