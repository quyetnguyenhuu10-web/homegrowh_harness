import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve, basename } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const success = (value: unknown) => ({ value, error: null })
const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 300; i++) { if (condition()) return; await new Promise<void>(done => setTimeout(done, 10)) }
  throw Error("pipeline condition timed out")
}
test("Send -> real file lock -> live token UI -> native EOF -> DB batch blocked -> history", async () => {
  const audit = join(root, ".verify-audit"); await mkdir(audit, { recursive: true })
  const temporary = await mkdtemp(join(audit, "desktop-send-")), workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  const store = createConversationStore()
  let releaseDatabase!: () => void, blocked = false, fullHistoryReads = 0
  const dbGate = new Promise<void>(done => { releaseDatabase = done })
  const database: PluginHandle = { async invoke(name, input) {
    if (name === "read_all") fullHistoryReads++
    if (name === "commit_session_delivery") { blocked = true; await dbGate }
    const result = await store.invoke(name, input)
    return result
  } }
  const events: SessionEvent[] = []
  let wake: (() => void) | undefined, sequence = 0, finished = false, lockObserved = false, statusQueries = 0
  const emit = (source: string, type: string, data: unknown) => {
    events.push({ kind: "event", sequence: ++sequence, timestamp_ms: Date.now(), source, type, data, level: 2,
      references: source === "provider" ? [{ type: "stream_id", value: "provider-1" }] : [] })
    wake?.(); wake = undefined
  }
  const session: PluginHandle = { async invoke(name, input) {
    if (name === "map_static_config") return success({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config") return success({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") {
      const metadata = await readFile(join(config.databaseRoot, basename(workspace), String(input.terminal_owner_id), "repo.json"), "utf8")
      lockObserved = metadata.includes('"access": "pending"')
      emit("session_runtime", "ready", { protocol_version: 4 })
      return success({ runtime_id: 1n, next_command_id: 1n })
    }
    if (name === "parse_event") return success(input.raw)
    if (name === "stream_event") {
      while (!events.length) await new Promise<void>(done => { wake = done })
      return success(events.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return success(true)
    if (name === "request_status") statusQueries++
    if (name === "start_request") {
      emit("sessions_v2", "request_start", { turn_id: 1 })
      emit("session_runtime", "command_finished", { command: "declare_request",
        result: { context_usage: 130, context_limit: 10000 } })
      emit("sessions_v2", "context_usage", { used: 250, limit: 10000 })
      emit("sessions_v2", "context_usage", { used: 300, limit: 10000 })
      // Presentation markers exercise every status without adding synthetic text rows.
      for (const response of ["reasoning", "tool", "content", "unclassified"])
        emit("provider", "status", { response })
      emit("provider", "data", { phase: "request", delta_sequence: 0,
        raw: JSON.stringify({ type: "response.output_text.delta", delta: "live before DB", output_index: 0 }) })
    }
    if (name === "complete_request") emit("sessions_v2", "session_finished", { turn_id: 1n })
    const status = { turn_id: 1n, model_finished: finished, tools_seen: 0n, tools_completed: 0n, next_tool: null }
    emit("session_runtime", "command_finished", { command: name, command_id: input.command_id })
    return success({ command_id: input.command_id, state: name === "complete_request" ? "finished" : "completed",
      result: name === "request_status" ? status : name === "runtime_terminals" ? [] : null })
  } }
  const summary = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [], context_limit: 10000 }
  const model: PluginHandle = { async invoke(name) { return success(name === "list_models" ? [summary] : summary) } }
  const registry: PluginRegistry = { async resolve(capability) { return { value: capability === "database.events" ? database
    : capability === "session.runtime" ? session : model, error: null } } }
  const ui = createDesktopUiState(), messages: HostEvent[] = []
  let disconnected = false
  const host = await createDesktopHost(config, registry, event => {
    messages.push(event)
    if (!disconnected) ui.receive(event)
  },
    undefined, undefined)
  try {
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    const owner = bootstrap.selectedId, current = ui.open(owner, "v")
    await host.request({ method: "open", conversationId: owner, viewId: "v" })
    ui.optimistic(owner, { id: "send-live", text: "hello" })
    const userRow = current.buffer.snapshot()[0]
    await host.request({ method: "send", input: { type: "send", id: "send-live", text: "hello", conversationId: owner,
      items: { model_id: "m", access: "internet_client" } } })
    expect(messages.filter(event => event.type === "status").map(event => event.text)[0]).toBe("Đang gọi mô hình")
    await waitFor(() => current.buffer.snapshot().some(row => row.type === "reply"))
    const live = current.buffer.snapshot().find(row => row.type === "reply")
    expect(lockObserved).toBe(true)
    expect(ui.activity.isRunning(owner)).toBe(true)
    expect(ui.activity.running(owner)).toMatchObject({
      sendId: "send-live", prompt: "hello",
    })
    expect(ui.activity.running(owner)?.startedAtMs).toBeGreaterThan(0)
    // The optimistic row remains local until native request_start. Its
    // authoritative echo replaces it with the same identity, never a duplicate.
    expect(current.buffer.snapshot()[0]).toMatchObject({
      id: userRow?.id, inputId: "send-live", content: "hello",
    })
    expect(current.buffer.snapshot().filter(row => row.type === "user")).toHaveLength(1)
    expect(live).toMatchObject({ content: "live before DB" })
    // Session events stay RAM-only until native EOF; the batch writer must
    // never block streaming or the renderer.
    expect(blocked).toBe(false)
    expect(messages.filter(event => event.type === "context_usage")).toEqual([
      { type: "context_usage", conversationId: owner, usage: { used: 130, limit: 10000 } },
      { type: "context_usage", conversationId: owner, usage: { used: 250, limit: 10000 } },
      { type: "context_usage", conversationId: owner, usage: { used: 300, limit: 10000 } },
    ])
    // Usage reaches the UI synchronously while the durable event lane is blocked.
    expect(ui.contextUsage.value()).toEqual({ used: 300, limit: 10000 })
    expect(messages.filter(event => event.type === "status").map(event => event.text)).toEqual([
      "Đang gọi mô hình", "Đang gọi mô hình", "Đang suy nghĩ", "Đang dùng công cụ",
      "Đang trả lời", "Đang gọi mô hình",
    ])
    await new Promise<void>(done => setTimeout(done, 30))
    expect(statusQueries).toBe(1)
    // Summary must render and complete even while SQLite is still blocked.
    emit("provider", "started", { phase: "summary" })
    await waitFor(() => current.buffer.snapshot().some(row => row.type === "tool" && row.name === "summary"))
    const runningSummary = current.buffer.snapshot().find(row => row.type === "tool" && row.name === "summary")
    expect(runningSummary).toMatchObject({ payload: { status: "running" }, lifecycle: { status: "running" } })
    emit("provider", "summary_snapshot", { phase: "summary", content: "compressed" })
    await waitFor(() => current.buffer.snapshot().some(row => row.type === "tool"
      && row.name === "summary" && row.payload.status === "completed"))
    const completedSummary = current.buffer.snapshot().find(row => row.type === "tool" && row.name === "summary")
    expect(completedSummary?.id).toBe(runningSummary?.id)
    expect(current.buffer.snapshot().filter(row => row.type === "tool" && row.name === "summary")).toHaveLength(1)
    // Simulate the renderer losing SSE events while unfocused, including the
    // completion status and durable final snapshot. The Session keeps running.
    disconnected = true
    finished = true
    emit("provider", "content_snapshot", { phase: "request", content: "live before DB" })
    emit("provider", "finished", { phase: "request" })
    emit("sessions_v2", "request_finished", { turn_id: 1 })
    // A completed native Session must NOT stay running until SQLite commits.
    // The pending raw event and terminal queues remain owned by the dispatcher.
    await waitFor(() => messages.some(event => event.type === "activity" && event.activity.status === "completed"))
    await waitFor(() => messages.some(event => event.type === "status" && event.text === ""))
    await waitFor(() => blocked)
    expect(blocked).toBe(true)
    releaseDatabase()
    expect(messages.filter(event => event.type === "status").at(-1)).toMatchObject({ text: "" })
    expect(ui.activity.isRunning(owner)).toBe(true)
    const recovered = await host.request({ method: "resync", conversationId: owner, viewId: "v" })
    expect(recovered).toMatchObject({ conversationId: owner, viewId: "v", atTail: true, status: "",
      activities: [{ conversationId: owner, sendId: "send-live", status: "completed" }] })
    if (!recovered || typeof recovered !== "object" || !("rows" in recovered)) throw Error("Missing resync snapshot")
    expect(ui.resync(recovered as Parameters<typeof ui.resync>[0])).toBe(true)
    expect(ui.activity.isRunning(owner)).toBe(false)
    expect(ui.activity.running(owner)).toBeNull()
    expect(current.buffer.snapshot().filter(row => row.id === live?.id)).toHaveLength(1)
    disconnected = false
    const repository = await readFile(join(config.databaseRoot, basename(workspace), owner, "repo.json"), "utf8")
    expect(repository).toContain('"access": "internet_client"')
    expect(repository).toContain('"network_access": "internet_client"')
    expect(repository).not.toContain('"pending"')
    const restored = ui.open(owner, "restored")
    await host.request({ method: "open", conversationId: owner, viewId: "restored" })
    const { activeSessionId: _sessionOwnership, ...finishedSummary } = completedSummary ?? {}
    expect(restored.buffer.snapshot().find(row => row.type === "tool" && row.name === "summary")).toEqual(finishedSummary)
    expect(restored.buffer.snapshot().find(row => row.type === "reply")?.id).toBe(live?.id)
    expect(restored.buffer.snapshot().find(row => row.type === "user")?.id).toBe("send-live")
    const afterRestore = fullHistoryReads
    await host.request({ method: "page", conversationId: owner, viewId: "restored",
      page: { type: "page", direction: "older", requestId: 1 } })
    expect(fullHistoryReads).toBe(afterRestore)
    // Even when a new durable event appears between page requests, Host must
    // project only that suffix and must never rescan the complete event log.
    const late = await database.invoke("append", { directory: join(config.databaseRoot, basename(workspace), owner),
      file: "conversation.db", event: { kind: "event", sequence: ++sequence,
        timestamp_ms: Date.now(), source: "provider", type: "content_snapshot", level: 2,
        references: [{ type: "desktop_run_id", value: "external-send" },
          { type: "stream_id", value: "provider-later" }],
        data: { phase: "request", content: "late durable event" },
      } })
    expect(late.error).toBeNull()
    const updated = ui.open(owner, "reopened-late")
    await host.request({ method: "open", conversationId: owner, viewId: "reopened-late" })
    expect(updated.buffer.snapshot().some(row => row.type === "reply" && row.content === "late durable event")).toBe(true)
    expect(fullHistoryReads).toBe(afterRestore)
    expect(messages.filter(event => event.type === "error")).toEqual([])
  } finally {
    finished = true; emit("sessions_v2", "request_finished", { turn_id: 1 })
    releaseDatabase(); await host.close(); await rm(temporary, { recursive: true, force: true })
  }
}, 15000)
