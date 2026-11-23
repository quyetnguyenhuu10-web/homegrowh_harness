import { createChatSendOwner } from "@hh/chat-client/send"
import { error as desktopError } from "@hh/desktop-protocol"
import { is_hh_error } from "@hh/error-contract"
import { expect, test } from "bun:test"
import { createSendOutcome } from "../src/backend/send_outcome.js"
import { createUiSendOwner } from "../../package/chat-workspace/src/ui/send_owner.js"
import { createDesktopUiState } from "../../package/chat-workspace/src/ui/state.public.js"
import { error, isRenderItem } from "../../package/chat-workspace/src/protocol.public.js"
const createState = () => createDesktopUiState({ error, isRenderItem })
import { createSendRequestOwner } from "../src/backend/send_request_owner.js"
import { runOwnedSend } from "../src/backend/send_lifecycle_owner.js"
import type { SessionEvent } from "../../package/chat-workspace/internal/session/dist/session.public.js"

const event = (type: string, error?: unknown): SessionEvent => ({
  kind: "event", source: "sessions_v2", type, level: 2, sequence: 1n,
  timestamp_ms: Date.now(), references: [], data: error ? { error } : {},
})
const reply = [{ type: "reply" as const, content: "Model answered" }]

test("request_start and terminal success without a token/tool proof do not commit the user turn", () => {
  const outcome = createSendOutcome("conversation", "send-401", is_hh_error)
  outcome.observe(event("request_start"))
  outcome.observe(event("session_finished"))
  expect(() => outcome.verify(reply)).toThrow(/did not observe a model token or tool call/)
})

test("401 before token fails, even after native request_start", () => {
  const outcome = createSendOutcome("conversation", "send-401", is_hh_error)
  outcome.observe(event("request_start"))
  outcome.observe(event("request_failed", {
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "Provider request could not be completed", data: [], causes: [{
      source: "model_protocol", operation: "request", type: "http_error",
      message: "HTTP request failed with status 401", data: [{ status_code: 401 }], causes: [],
    }],
  }))
  expect(() => outcome.verify([])).toThrow(/Provider request could not be completed/)
})

test("once native model_response_started occurs a later Request failure cannot undo acceptance", () => {
  const outcome = createSendOutcome("conversation", "send-started", is_hh_error)
  outcome.observe(event("request_start"))
  outcome.observe(event("model_response_started"))
  outcome.observe(event("request_finished"))
  outcome.observe(event("session_finished"))
  expect(() => outcome.verify(reply)).not.toThrow()
})

test("native no-token failure retracts only the failed row and restores text/images", () => {
  const ui = createState()
  ui.open("conversation", "view")
  const image = { id: "asset", mime: "image/png", size: 25 }
  const input = { id: "unaccepted", conversationId: "conversation",
    text: "Request not accepted", images: [image] }
  ui.optimistic("conversation", input)
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [{ type: "user", id: "accepted",
      inputId: "accepted", content: "Earlier accepted message" }] } })
  const recovered: unknown[] = []
  const storage = new Map<string, string>()
  const owner = createUiSendOwner({
    getItem(key) { return storage.get(key) ?? null },
    setItem(key, value) { storage.set(key, value) },
  }, draft => { recovered.push(draft) } ,desktopError, createChatSendOwner)
  owner.begin(input)
  owner.wasFailed("unaccepted") // the HTTP ACK has finished; native outcome is still pending
  owner.terminal("conversation", "unaccepted", "failed", true)
  ui.receive({ type: "activity", activity: {
    conversationId: "conversation", sendId: "unaccepted", status: "failed",
    retractUserMessage: true,
  } })
  expect(recovered).toEqual([input])
  expect(ui.current()?.buffer.snapshot().filter(row => row.type === "user")
    .map(row => row.inputId)).toEqual(["accepted"])
  owner.terminal("conversation", "unaccepted", "failed", true)
  expect(recovered).toHaveLength(1)
})

test("confirmed model output retains its user row and consumes draft on late failure", () => {
  const storage = new Map<string, string>()
  const recovered: unknown[] = []
  const owner = createUiSendOwner({
    getItem(key) { return storage.get(key) ?? null },
    setItem(key, value) { storage.set(key, value) },
  }, draft => { recovered.push(draft) } ,desktopError, createChatSendOwner)
  owner.begin({ id: "confirmed", conversationId: "conversation", text: "User prefix" })
  owner.terminal("conversation", "confirmed", "failed", false)
  owner.recoverOrphans("conversation", new Set())
  expect(recovered).toEqual([])
})

test("backend native 401 without proof removes the RAM user and signals UI retraction", async () => {
  const activities: { status: string; retract: boolean }[] = []
  let marked = 0
  let removed = 0
  const tasks = new Set<Promise<void>>()
  const sent = new Map()
  const active = new Map()
  const controls = new Map()
  const failure = { source: "model_protocol", operation: "request", type: "http_error",
    message: "HTTP request failed with status 401", data: [{ status_code: 401 }], causes: [] }
  const deps = {
    ownerFor: () => ({ id: "conversation", directory: "fixture" }),
    sends: sent, active, controls, tasks, undoTasks: new Map(), sendTasks: new Map(),
    sessionRows: {
      begin: async () => {},
      handoff: async (_owner: string, _id: string, retract: boolean) => { if (retract) removed++ },
      rows: async () => [{ type: "user", id: "send", inputId: "send", content: "Not accepted" }],
      remove: async () => { removed++ },
      isActive: () => false,
    },
    flow: {
      cancelledInPreflight: Symbol(),
      runSend: async (_owner: unknown, _input: unknown, control: { phase: string }) => {
        control.phase = "native"
        throw failure
      },
      retractUnaccepted: async () => { marked++ },
      checkpointHandoff: async () => {}, flushCompleted: () => {},
      clearCancelRows: () => {},
    },
    onAdmitted() {}, onReleased() {}, isClosing: () => false,
    models: () => [], runOwnedSend,
    runtimes: new Map(),
    sessionPlugin: {},
    emit: () => {},
    activity: (_owner: string, _id: string, status: string, retract: boolean) => {
      activities.push({ status, retract: retract === true })
    },
    publishStatus: () => {},
    rejectWorkspaceApprovals: () => {}, rejectExtensionApprovals: () => {},
    rejectTerminalApprovals: () => {},
    report: () => failure,
  } as unknown as Parameters<typeof createSendRequestOwner>[0]
  const requestOwner = createSendRequestOwner(deps)
  expect(await requestOwner.send({ type: "send", id: "send",
    conversationId: "conversation", text: "Not accepted", items: {} })).toEqual({
      accepted: true, sendId: "send",
    })
  await Promise.all([...tasks])
  expect(marked).toBe(1)
  expect(removed).toBe(1)
  expect(activities.at(-1)).toEqual({ status: "failed", retract: true })
})
