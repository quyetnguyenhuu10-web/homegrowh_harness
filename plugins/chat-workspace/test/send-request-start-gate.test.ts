import { createChatSendOwner } from "../../../package/chat-client/src/send.public.js"
import { error as desktopError } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import { createUiSendOwner } from "../../../package/chat-workspace/src/ui/send_owner.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from
  "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const ok = (value: unknown) => ({ error: null, value })
const wait = async (test: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (test()) return
    await Bun.sleep(10)
  }
  throw Error("Send request-start gate did not settle")
}

test("failed native registration retracts the user row in UI while retaining pre-native config", async () => {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temp = await mkdtemp(join(root, ".verify-audit", "send-preflight-"))
  const workspace = join(temp, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace,
    runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temp, "db") })
  const store = createConversationStore()
  const model = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [] }
  let reachedStart = false
  const session: PluginHandle = { async invoke(name) {
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config")
      return ok({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "register_session") return { value: null, error: {
      source: "sessions_v2", operation: "register_session", type: "state_error",
      message: "Native refused registration", data: [], causes: [],
    } }
    if (name === "start_request") reachedStart = true
    if (name === "close_runtime") return ok(true)
    throw Error("Unexpected Session invocation: " + name)
  } }
  const models: PluginHandle = { async invoke(name) {
    return ok(name === "list_models" ? [model] : model)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "database.events" ? store
      : capability === "session.runtime" ? session : models)
  } }
  const emitted: HostEvent[] = [], ui = createDesktopUiState()
  const host = await createDesktopHost(config, registry, event => {
    emitted.push(event)
    ui.receive(event)
  })
  try {
    const { selectedId: owner } = await host.request({ method: "bootstrap" }) as Bootstrap
    const selected = ui.open(owner, "visible")
    await host.request({ method: "open", conversationId: owner, viewId: "visible" })
    const text = "Do not persist this failed Send", id = "unregistered-send"
    const restored: unknown[] = []
    const ledger = createUiSendOwner({
      getItem: () => null, setItem: () => {},
    }, draft => restored.push(draft) ,desktopError, createChatSendOwner)
    const input = { type: "send" as const, id, conversationId: owner,
      text, items: { model_id: "m", access: "none" } }
    ledger.begin(input)
    const retract = ui.optimistic(owner, { id, text })
    expect(selected.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
    expect(await host.request({ method: "send", input })).toMatchObject({ accepted: true, sendId: id })
    await wait(() => emitted.some(event => event.type === "activity"
      && event.activity.sendId === id && event.activity.status === "failed"))
    expect(emitted.find(event => event.type === "activity"
      && event.activity.sendId === id && event.activity.status === "failed"))
      .toMatchObject({ activity: { retractUserMessage: true } })
    ledger.terminal(owner, id, "failed")
    retract()
    expect(restored).toHaveLength(0) // The HTTP ACK has not released the Composer.
    expect(reachedStart).toBe(false)
    expect(selected.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(0)
    expect(emitted.some(event => event.type === "render"
      && event.change.type === "append"
      && event.change.items.some(row => row.type === "user" && row.inputId === id))).toBe(true)
    const location = { directory: join(config.databaseRoot, basename(workspace), owner),
      file: "conversation.db" }
    const saved = await store.invoke("read_all", location)
    expect(saved.error).toBeNull()
    expect((saved.value as SessionEvent[]).filter(event => event.type === "session_config")).toHaveLength(1)
    const fresh = await host.request({ method: "resync", conversationId: owner, viewId: "visible" }) as {
      rows: { type: string }[]
    }
    expect(fresh.rows.filter(row => row.type === "user")).toHaveLength(0)
    ui.resync(fresh as Parameters<typeof ui.resync>[0])
    expect(selected.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(0)
  } finally {
    await host.close()
    await rm(temp, { recursive: true, force: true })
  }
}, 25_000)

async function startedRequestScenario(providerFailure: boolean) {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temp = await mkdtemp(join(root, ".verify-audit", "send-started-"))
  const workspace = join(temp, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace,
    runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temp, "db") })
  const store = createConversationStore()
  const model = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [] }
  let seq = 0, wake: (() => void) | undefined
  const events: SessionEvent[] = []
  const emit = (source: string, type: string, data: unknown = {}) => {
    events.push({ kind: "event", sequence: ++seq, timestamp_ms: Date.now(),
      source, type, data, level: 2,
      references: source === "provider" ? [{ type: "stream_id", value: "gated-stream" }] : [] })
    wake?.()
    wake = undefined
  }
  let releaseStart!: () => void, startWaiting = false
  const startGate = new Promise<void>(resolve => { releaseStart = resolve })
  const session: PluginHandle = { async invoke(name, args) {
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config")
      return ok({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "parse_event") return ok(args.raw)
    if (name === "stream_event") {
      while (!events.length) await new Promise<void>(resolve => { wake = resolve })
      return ok(events.shift())
    }
    if (name === "close_runtime" || name === "release_persistent_runtime") return ok(null)
    if (name === "start_request") {
      startWaiting = true
      await startGate
      emit("sessions_v2", "request_start", { turn_id: 1n })
      if (providerFailure) emit("sessions_v2", "request_failed", { turn_id: 1n,
        error: { source: "model_protocol", operation: "request", type: "dependency_error",
          message: "Upstream rejected request", data: [], causes: [] } })
      else emit("provider", "content_snapshot", { phase: "request", content: "Accepted answer" })
    }
    if (name === "complete_request") {
      emit("sessions_v2", "request_finished", { turn_id: 1n })
      emit("sessions_v2", "session_finished", { turn_id: 1n })
    }
    if (name === "close") emit("session_runtime", "command_finished", { command_id: args.command_id })
    return ok({ command_id: args.command_id, state: name === "complete_request" ? "finished" : "completed",
      result: name === "request_status"
        ? { turn_id: 1n, model_finished: true, tools_seen: 0n, tools_completed: 0n, next_tool: null }
        : name === "runtime_terminals" ? [] : null })
  } }
  const models: PluginHandle = { async invoke(name) {
    return ok(name === "list_models" ? [model] : model)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "database.events" ? store
      : capability === "session.runtime" ? session : models)
  } }
  const emitted: HostEvent[] = [], ui = createDesktopUiState()
  let ledger: ReturnType<typeof createUiSendOwner> | null = null
  const host = await createDesktopHost(config, registry, event => {
    emitted.push(event)
    ui.receive(event)
    if (event.type === "activity" && event.activity.status !== "running")
      ledger?.terminal(event.activity.conversationId, event.activity.sendId, event.activity.status)
  })
  try {
    const { selectedId: owner } = await host.request({ method: "bootstrap" }) as Bootstrap
    const current = ui.open(owner, "visible")
    await host.request({ method: "open", conversationId: owner, viewId: "visible" })
    const id = "native-start-gated", location = {
      directory: join(config.databaseRoot, basename(workspace), owner), file: "conversation.db" }
    const text = "Commit only after native Request"
    const recovered: unknown[] = []
    ledger = createUiSendOwner({ getItem: () => null, setItem: () => {} },
      draft => recovered.push(draft) ,desktopError, createChatSendOwner)
    const sending = ledger.dispatch({
      type: "send", id, conversationId: owner, text, items: { model_id: "m", access: "none" },
    }, {
      current: () => ({ owner, viewId: "visible" }),
      running: () => null, isRunning: () => false,
      optimistic: (conversationId, draft) => ui.optimistic(conversationId, draft),
      optimisticCancel: () => () => {},
      request: request => host.request(request), waitAccess: async () => {},
      status: () => {}, clearStatus: () => {}, onNewSend: () => {}, report: () => {},
    })
    await wait(() => startWaiting)
    let settled = false
    void Promise.resolve(sending).then(() => { settled = true })
    await Bun.sleep(5)
    expect(settled).toBe(true) // HTTP ACK only; Session still running.
    expect(current.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
    const early = await store.invoke("read_all", location)
    expect(early.error).toBeNull()
    expect((early.value as SessionEvent[]).filter(event => event.type === "user_message")).toHaveLength(0)
    expect((early.value as SessionEvent[]).filter(event => event.type === "session_config")).toHaveLength(1)
    expect(emitted.some(event => event.type === "render" && event.change.type === "append"
      && event.change.items.some(row => row.type === "user" && row.inputId === id))).toBe(true)
    releaseStart()
    const status = providerFailure ? "failed" : "completed"
    await wait(() => emitted.some(event => event.type === "activity"
      && event.activity.sendId === id && event.activity.status === status))
    expect(await sending).toBe(true)
    expect(emitted.filter(event => event.type === "render" && event.change.type === "append"
      && event.change.items.some(row => row.type === "user" && row.inputId === id)))
      .toHaveLength(1)
    // The pre-native config is already durable. The user event enters RAM
    // immediately and only reaches SQLite through the Session EOF batch.
    let durable: SessionEvent[] = []
    for (let attempt = 0; attempt < 300; attempt++) {
      const saved = await store.invoke("read_all", location)
      expect(saved.error).toBeNull()
      durable = saved.value as SessionEvent[]
      if (durable.some(event => event.type === "user_message")
        && durable.some(event => event.type === "session_config")) break
      await Bun.sleep(10)
    }
    expect(durable.filter(event => event.type === "user_message")).toHaveLength(1)
    expect(durable.filter(event => event.type === "session_config")).toHaveLength(1)
    expect(durable.find(event => event.type === "user_message")?.data)
      .toMatchObject({ input_id: id })
    expect((durable.find(event => event.type === "user_message")?.data as Record<string, unknown>)
      ?.user_message_failed).toBeUndefined()
    if (!providerFailure) {
      const types = durable.map(event => event.type)
      expect(types.indexOf("user_message")).toBeLessThan(types.indexOf("content_snapshot"))
    }
    if (providerFailure) {
      // A provider error AFTER request_start does not retract an accepted
      // user turn. Removing it changes the next model prefix/cache key.
      expect(emitted.find(event => event.type === "activity"
        && event.activity.sendId === id && event.activity.status === "failed"))
        .not.toMatchObject({ activity: { retractUserMessage: true } })
      expect(recovered).toHaveLength(0)
      expect(current.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
      const resync = await host.request({ method: "resync", conversationId: owner, viewId: "visible" }) as {
        rows: { type: string }[]
      }
      expect(resync.rows.filter(row => row.type === "user")).toHaveLength(1)
      ui.resync(resync as Parameters<typeof ui.resync>[0])
      expect(current.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
      await host.request({ method: "open", conversationId: owner, viewId: "restored" })
      const cold = await store.invoke("read_display_cache_page", { ...location,
        direction: "latest", limit: 20 })
      expect(cold.error).toBeNull()
      expect((cold.value as { rows: { row: { type: string } }[] }).rows
        .filter(entry => entry.row.type === "user")).toHaveLength(1)
    } else {
      const snapshot = current.buffer.snapshot()
      expect(snapshot.findIndex(row => row.type === "user" && row.inputId === id))
        .toBeLessThan(snapshot.findIndex(row => row.type === "reply"))
    }
  } finally {
    releaseStart()
    await host.close()
    await rm(temp, { recursive: true, force: true })
  }
}

test("successful Send shows user immediately, saves config pre-native and user only at EOF", async () => {
  await startedRequestScenario(false)
}, 25_000)

test("upstream failure after request_start preserves user in UI/DB/history and model prefix", async () => {
  await startedRequestScenario(true)
}, 25_000)

test("only an explicit pre-request failure retracts a user bubble, including late render echoes", () => {
  const ui = createDesktopUiState()
  const current = ui.open("conversation", "view")
  ui.optimistic("conversation", { id: "send-1", text: "Draft" })
  const real = { type: "user" as const, id: "user:conversation:send-1",
    inputId: "send-1", content: "Draft", timestampMs: Date.now() }
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [real] } })
  expect(current.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [{ type: "reply", id: "reply", content: "Output" }] } })
  ui.receive({ type: "activity", activity: {
    conversationId: "conversation", sendId: "send-1", status: "failed",
    retractUserMessage: true } })
  expect(current.buffer.snapshot().map(row => row.type)).toEqual(["reply"])
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [real] } })
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "update", id: real.id, item: real } })
  expect(current.buffer.snapshot().map(row => row.type)).toEqual(["reply"])
})

test("a failed Request with no retract proof leaves its user row visible on resync", () => {
  const ui = createDesktopUiState()
  const current = ui.open("conversation", "view")
  ui.optimistic("conversation", { id: "started", text: "Preserve prefix" })
  ui.receive({ type: "activity", activity: {
    conversationId: "conversation", sendId: "started", status: "failed" } })
  expect(current.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
})
