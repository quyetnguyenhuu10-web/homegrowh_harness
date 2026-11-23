import { expect, test } from "bun:test"
import { createInterventionQueue } from "../../package/chat-client/src/intervention.public.ts"
import { createSendRequestOwner } from "../src/backend/send_request_owner.js"
import { runOwnedSend } from "../src/backend/send_lifecycle_owner.js"
import { normalize_error } from "@hh/error-contract"
import type { ActiveControl } from "../src/backend/host.types.js"
import type { ConversationActivityEvent, ChatInput } from "@hh/desktop-protocol/types"

const draft = (id: string, text = id) => ({ id, text, conversationId: "owner" })
const gate = () => { let release!: () => void; const promise = new Promise<void>(done => { release = done }); return { promise, release } }
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

test("FIFO promotion carries only never-confirmed text to a new normal Send identity", () => {
  const q = createInterventionQueue(() => {})
  q.add(draft("confirmed"), "owner", "old")
  q.beginConfirm("owner", "confirmed", "old")
  q.add(draft("rejected"), "owner", "old")
  q.beginConfirm("owner", "rejected", "old"); q.confirmFailed("owner", "rejected", "old")
  q.add(draft("first", "Original"), "owner", "old")
  q.edit("owner", "first", "Edited user text", "old")
  q.add(draft("second"), "owner", "old")
  q.add({ id: "other", text: "Other conversation", conversationId: "elsewhere" }, "elsewhere", "else-send")
  expect(q.prepareNextSend("owner", "old")).toEqual({ type: "intervention", ...draft("first", "Edited user text"), status: "submitting" })
  expect(q.list("owner").map(item => item.id)).toEqual(["first", "second"])
  expect(() => q.beginConfirm("owner", "first", "first")).toThrow()
  expect(() => q.forProof("owner", "first", "first")).toThrow()
  q.finishNextSend("owner", "first")
  expect(q.edit("owner", "second", "Revised tail", "first").status).toBe("queued")
  expect(q.prepareNextSend("owner", "first")).toMatchObject({ id: "second", text: "Revised tail" })
  q.finishNextSend("owner", "second")
  expect(q.list("owner")).toEqual([])
  expect(q.list("elsewhere").map(item => item.id)).toEqual(["other"])
})

test("failed automatic admission restores the exact untouched draft and tail; a later normal Send can adopt them", () => {
  const q = createInterventionQueue(() => {})
  q.add(draft("one"), "owner", "old"); q.add(draft("two"), "owner", "old")
  q.prepareNextSend("owner", "old"); q.failNextSend("owner", "one")
  expect(q.list("owner").map(item => [item.id, item.status])).toEqual([["one", "queued"], ["two", "queued"]])
  q.bindUnsent("owner", "manual")
  expect(q.edit("owner", "one", "Retained text", "manual").text).toBe("Retained text")
  expect(q.remove("owner", "two", "manual")).toBe(true)
  expect(q.prepareNextSend("owner", "manual")).toMatchObject({ id: "one", text: "Retained text" })
})

function fixture(options: { failClose?: boolean; failHandoff?: boolean } = {}) {
  const active = new Map<string, string>(), controls = new Map<string, ActiveControl>()
  const sends = new Map<string, { fingerprint: string; activity: ConversationActivityEvent }>()
  const runtimes = new Map<string, number | bigint>(), tasks = new Set<Promise<void>>()
  const native = gate(), worker = gate(), admission = gate()
  const inputs: ChatInput[] = [], admitted: string[] = [], released: string[] = [], failures: unknown[] = []
  const queue = createInterventionQueue(() => {})
  let afterRelease: (owner: string, sendId: string) => void = () => {}
  let ram = false, closing = false, blockAdmission = false
  const owner = createSendRequestOwner({ ownerFor: id => ({ id, directory: "fixture" }), active, controls, sends,
    runtimes, tasks, sendTasks: new Map(), undoTasks: new Map(), isClosing: () => closing,
    sessionRows: { begin: async () => { if (blockAdmission) await admission.promise; ram = true }, isActive: () => ram,
      handoff: async () => { await worker.promise; if (options.failHandoff) throw Error("RAM handoff refused"); ram = false } },
    flow: { cancelledInPreflight: Symbol("cancelled"),
      async runSend(_target, input, control) {
        inputs.push(input)
        if (control.cancelBeforeNative.signal.aborted) throw Error("No native started during shutdown")
        control.phase = "native"; control.modelResponded = true; runtimes.set("owner", 1)
        await native.promise
        if (options.failClose) throw Error("Native closure unresolved")
        runtimes.delete("owner")
      }, checkpointHandoff: async () => {}, retractUnaccepted: async () => {}, clearCancelRows() {}, flushCompleted() {} },
    onAdmitted: (id, sendId) => { admitted.push(sendId); queue.bindUnsent(id, sendId) },
    onReleased: (id, sendId) => { released.push(sendId); afterRelease(id, sendId) },
    models: () => [], checkImages: async () => {}, runOwnedSend,
    invalidSend: message => ({ source: "test", operation: "send", type: "state_error", message, data: [], causes: [] }),
    closeRuntime: async () => { if (options.failClose) throw Error("Close refused"); runtimes.delete("owner") },
    normalize: (cause, operation) => normalize_error(cause, { source: "test", operation }),
    isError: (cause): cause is ReturnType<typeof normalize_error> => !!cause && typeof cause === "object" && "source" in cause,
    emit() {}, activity() {}, publishStatus() {}, rejectWorkspaceApprovals() {}, rejectExtensionApprovals() {},
    // No unsandboxed TerminalRun request is issued by these queue fixtures;
    // provide the same explicit terminal-consent cleanup capability as Host.
    rejectTerminalApprovals() {},
    report: cause => { failures.push(cause); return normalize_error(cause, { source: "test", operation: "report" }) } })
  return { owner, active, inputs, admitted, released, failures, native, worker, admission, tasks, queue,
    afterRelease: (handler: typeof afterRelease) => { afterRelease = handler },
    shutdown: () => { closing = true }, block: () => { blockAdmission = true } }
}

test("metadata admission reservation excludes a competing UI Send and requires its exact opaque token", async () => {
  const f = fixture()
  const reservation = f.owner.reserve("owner", "queued")
  const input: ChatInput = { type: "send", id: "queued", conversationId: "owner", text: "New turn", items: {} }
  await expect(f.owner.send({ ...input, id: "competing" })).rejects.toMatchObject({ type: "state_error" })
  await expect(f.owner.send(input, { ...reservation })).rejects.toMatchObject({ type: "state_error" })
  f.owner.releaseReservation({ ...reservation }); expect(f.active.get("owner")).toBe("queued")
  expect(await f.owner.send(input, reservation)).toEqual({ accepted: true, sendId: "queued" })
  f.owner.releaseReservation(reservation); expect(f.active.get("owner")).toBe("queued")
  expect(f.admitted).toEqual(["queued"])
  f.native.release(); f.worker.release(); await Promise.all([...f.tasks])
  expect(f.released).toEqual(["queued"]); expect(f.active.has("owner")).toBe(false)
})

test("next-queue callback waits for native close AND RAM handoff, not just tool/HTTP completion", async () => {
  const f = fixture()
  await f.owner.send({ type: "send", id: "first", conversationId: "owner", text: "Task", items: {} })
  await tick(); expect(f.released).toEqual([])
  f.native.release(); await tick(); expect(f.released).toEqual([])
  expect(f.active.get("owner")).toBe("first")
  f.worker.release(); await Promise.all([...f.tasks]); expect(f.released).toEqual(["first"])
})

for (const options of [{ failClose: true }, { failHandoff: true }]) test(`unresolved lifecycle never releases drafts: ${JSON.stringify(options)}`, async () => {
  const f = fixture(options)
  await f.owner.send({ type: "send", id: "first", conversationId: "owner", text: "Task", items: {} })
  f.native.release(); f.worker.release(); await Promise.all([...f.tasks])
  expect(f.released).toEqual([]); expect(f.active.get("owner")).toBe("first")
  expect(f.failures.length).toBeGreaterThan(0)
})

test("shutdown during asynchronous RAM admission aborts preflight before it can start native", async () => {
  const f = fixture(); f.block()
  const reservation = f.owner.reserve("owner", "next")
  const accepted = f.owner.send({ type: "send", id: "next", conversationId: "owner", text: "Pending", items: {} }, reservation)
  await tick()
  expect(f.admitted).toEqual(["next"])
  f.shutdown(); f.admission.release()
  await accepted; f.worker.release(); await Promise.all([...f.tasks])
  expect(f.inputs).toHaveLength(1)
  expect(f.failures[0]).toMatchObject({ message: "No native started during shutdown" })
  expect(() => f.owner.reserve("owner", "another")).toThrow()
})


test("composed queue/admission/lifecycle ports run each untouched prompt as a separate Send in FIFO order", async () => {
  const f = fixture(), metadata = gate(), dispatches: Promise<void>[] = []
  const continuationErrors: unknown[] = []
  f.afterRelease((id, ended) => {
    const next = f.queue.prepareNextSend(id, ended)
    if (!next) return
    const reservation = f.owner.reserve(id, next.id)
    const dispatch = (async () => {
      await metadata.promise
      await f.owner.send({ type: "send", id: next.id, conversationId: id, text: next.text,
        items: { model_id: "m", access: "none" } }, reservation)
      f.queue.finishNextSend(id, next.id)
    })().catch(cause => { continuationErrors.push(cause) })
    dispatches.push(dispatch)
  })
  await f.owner.send({ type: "send", id: "original", conversationId: "owner", text: "Initial", items: {} })
  f.queue.add(draft("one", "First pending"), "owner", "original")
  f.queue.add(draft("two", "Second pending"), "owner", "original")
  f.queue.edit("owner", "two", "Edited second pending", "original")
  f.native.release(); f.worker.release(); await tick()
  expect(f.active.get("owner")).toBe("one")
  await expect(f.owner.send({ type: "send", id: "racing", conversationId: "owner", text: "Race", items: {} }))
    .rejects.toMatchObject({ type: "state_error" })
  metadata.release()
  for (let i = 0; i < 50 && f.released.length < 3; i++) await tick()
  await Promise.all(dispatches)
  expect(f.inputs.map(input => [input.id, input.text])).toEqual([
    ["original", "Initial"], ["one", "First pending"], ["two", "Edited second pending"],
  ])
  expect(f.released).toEqual(["original", "one", "two"])
  expect(f.queue.list("owner")).toEqual([])
  expect(continuationErrors).toEqual([])
  expect(f.failures).toEqual([])
})


test("a failed queue notification preserves unsent text without an ownerless submitting draft", () => {
  const failure = { source: "transport", operation: "publish", type: "buffer_full", message: "Full", data: [], causes: [] }
  let blocked = false
  const q = createInterventionQueue(() => { if (blocked) throw failure })
  q.add(draft("pending", "Keep exact text"), "owner", "old")
  blocked = true
  try { q.prepareNextSend("owner", "old"); throw Error("Expected original failure") }
  catch (cause) { expect(cause).toBe(failure) }
  expect(q.list("owner")).toEqual([{ type: "intervention", ...draft("pending", "Keep exact text"), status: "queued" }])
  blocked = false
  q.bindUnsent("owner", "manual")
  expect(q.edit("owner", "pending", "Still editable", "manual").status).toBe("queued")
})
