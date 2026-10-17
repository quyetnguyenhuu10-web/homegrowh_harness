import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve, basename } from "node:path"
import { plugin } from "../../../plugins/database/src/index.js"
import { createDesktopHost } from "../src/backend/host.public.js"
import { readConfig } from "../src/backend/config.js"
import { createDesktopUiState } from "../../../plugins/ui/src/desktop/state.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from "../package/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "../src/protocol.js"

const root = resolve(import.meta.dir, "../../..")
const success = (value: unknown) => ({ value, error: null })
const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 300; i++) { if (condition()) return; await new Promise<void>(done => setTimeout(done, 10)) }
  throw Error("pipeline condition timed out")
}
test("Send -> real file lock -> public Session -> token UI while DB is blocked -> snapshot -> history", async () => {
  const audit = join(root, ".verify-audit"); await mkdir(audit, { recursive: true })
  const temporary = await mkdtemp(join(audit, "desktop-send-")), workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db") })
  const manifest: { apis: { name: string; id: number }[] } = JSON.parse(await readFile(join(root, "plugins/database/plugin.json"), "utf8"))
  const ids = new Map(manifest.apis.map(api => [api.name, api.id]))
  let releaseDatabase!: () => void, blocked = false
  const dbGate = new Promise<void>(done => { releaseDatabase = done })
  const database: PluginHandle = { async invoke(name, input) {
    if (name === "append_delivery" && typeof input.event === "object" && input.event !== null
      && "type" in input.event && input.event.type === "data") { blocked = true; await dbGate }
    const result = await plugin.invoke({ api: ids.get(name) ?? -1, input })
    if (Array.isArray(result)) throw Error("Unexpected database error-queue response")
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
    if (name === "build_session_config") return success({ model: {}, runtime: {}, conversation: {} })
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
      // Presentation markers exercise every status without adding synthetic text rows.
      for (const response of ["reasoning", "tool", "content", "unclassified"])
        emit("provider", "status", { response })
      emit("provider", "data", { phase: "request", delta_sequence: 0,
        raw: JSON.stringify({ type: "response.output_text.delta", delta: "live before DB", output_index: 0 }) })
    }
    const status = { turn_id: 1n, model_finished: finished, tools_seen: 0n, tools_completed: 0n, next_tool: null }
    emit("session_runtime", "command_finished", { command: name, command_id: input.command_id })
    return success({ command_id: input.command_id, state: name === "complete_request" ? "finished" : "completed",
      result: name === "request_status" ? status : null })
  } }
  const summary = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [], context_limit: 10000 }
  const model: PluginHandle = { async invoke(name) { return success(name === "list_models" ? [summary] : summary) } }
  const registry: PluginRegistry = { async resolve(capability) { return { value: capability === "database.events" ? database
    : capability === "session.runtime" ? session : model, error: null } } }
  const ui = createDesktopUiState(), messages: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => { messages.push(event); ui.receive(event) })
  try {
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    const owner = bootstrap.selectedId, current = ui.open(owner, "v")
    await host.request({ method: "open", conversationId: owner, viewId: "v" })
    ui.optimistic(owner, { id: "send-live", text: "hello" })
    const userRow = current.buffer.snapshot()[0]
    await host.request({ method: "send", input: { type: "send", id: "send-live", text: "hello", conversationId: owner,
      items: { model_id: "m", access: "none" } } })
    expect(messages.filter(event => event.type === "status").map(event => event.text)[0]).toBe("Đang gọi mô hình")
    await waitFor(() => blocked && current.buffer.snapshot().some(row => row.type === "reply"))
    const live = current.buffer.snapshot().find(row => row.type === "reply")
    expect(lockObserved).toBe(true)
    expect(ui.activity.isRunning(owner)).toBe(true)
    expect(current.buffer.snapshot()[0]).toBe(userRow)
    expect(live).toMatchObject({ content: "live before DB" })
    expect(messages.filter(event => event.type === "status").map(event => event.text)).toEqual([
      "Đang gọi mô hình", "Đang gọi mô hình", "Đang suy nghĩ", "Đang dùng công cụ",
      "Đang trả lời", "Đang gọi mô hình",
    ])
    await new Promise<void>(done => setTimeout(done, 30))
    expect(statusQueries).toBe(1)
    finished = true
    emit("provider", "content_snapshot", { phase: "request", content: "live before DB" })
    emit("provider", "finished", { phase: "request" })
    emit("sessions_v2", "request_finished", { turn_id: 1 })
    releaseDatabase()
    await waitFor(() => messages.some(event => event.type === "activity" && event.activity.status === "completed"))
    await waitFor(() => messages.some(event => event.type === "status" && event.text === ""))
    expect(messages.filter(event => event.type === "status").at(-1)).toMatchObject({ text: "" })
    expect(ui.activity.isRunning(owner)).toBe(false)
    expect(current.buffer.snapshot().filter(row => row.id === live?.id)).toHaveLength(1)
    const repository = await readFile(join(config.databaseRoot, basename(workspace), owner, "repo.json"), "utf8")
    expect(repository).toContain('"access": "none"')
    expect(repository).not.toContain('"pending"')
    const restored = ui.open(owner, "restored")
    await host.request({ method: "open", conversationId: owner, viewId: "restored" })
    expect(restored.buffer.snapshot().find(row => row.type === "reply")?.id).toBe(live?.id)
    expect(restored.buffer.snapshot().find(row => row.type === "user")?.id).toBe("send-live")
    expect(messages.filter(event => event.type === "error")).toEqual([])
  } finally {
    finished = true; emit("sessions_v2", "request_finished", { turn_id: 1 })
    releaseDatabase(); await host.close(); await rm(temporary, { recursive: true, force: true })
  }
}, 15000)
