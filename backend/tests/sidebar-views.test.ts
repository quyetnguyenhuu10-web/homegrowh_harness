import { error, object } from "../../package/chat-workspace/src/protocol.public.js"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, DesktopResync, HostEvent } from "../../package/chat-workspace/src/protocol.public.js"

const root = resolve(import.meta.dir, "../..")
const ok = (value: unknown) => ({ value, error: null })
async function until(predicate: () => boolean) {
  for (let i = 0; i < 400; i++) { if (predicate()) return; await Bun.sleep(10) }
  throw Error("Sidebar fixture timed out")
}
async function fixture() {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit/sidebar-views-")), workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") }, { error, object })
  const database = createConversationStore(), calls: string[] = [], events: HostEvent[] = [], queue: SessionEvent[] = []
  let wake: (() => void) | undefined, sequence = 0
  const emit = (source: string, type: string, data: unknown = {}) => {
    queue.push({ kind: "event", source, type, sequence: ++sequence, timestamp_ms: Date.now(), level: 2, references: [], data })
    wake?.(); wake = undefined
  }
  const session: PluginHandle = { async invoke(name, input) {
    calls.push(name)
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses", protocol_id: "openai_responses" } })
    if (name === "build_session_config") return ok({ model: { url: "http://localhost/v1/responses" },
      protocol: {}, tools: {}, context: {}, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "parse_event") return ok(input.raw)
    if (name === "stream_event") {
      while (!queue.length) await new Promise<void>(done => { wake = done })
      return ok(queue.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok(true)
    if (name === "start_request") emit("sessions_v2", "request_start", { turn_id: 1, loop_id: "sidebar-loop" })
    if (name === "cancel_session") {
      emit("sessions_v2", "cancel_finished", { command_id: input.command_id })
      emit("session_runtime", "command_finished", { command_id: input.command_id, command: name, state: "closed" })
      return ok({ command_id: input.command_id, submitted: true })
    }
    emit("session_runtime", "command_finished", { command_id: input.command_id, command: name })
    return ok({ command_id: input.command_id, state: "streaming", result: name === "request_status"
      ? { turn_id: 1n, model_finished: false, tools_seen: 0n, tools_completed: 0n, next_tool: null } : null })
  } }
  const model = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [], context_limit: 10000 }
  const catalog: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [model] : model) } }
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "database.events" ? database : capability === "session.runtime" ? session : catalog)
  } }
  const host = await createDesktopHost(config, registry, event => events.push(event))
  const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
  return { host, calls, events, emit, owner: bootstrap.selectedId, workspace,
    async close() { try { await host.close() } finally { await rm(temporary, { recursive: true, force: true }) } } }
}

test("secondary open/resync/release never replaces primary or cancels a running conversation", async () => {
  const f = await fixture()
  try {
    const other = await f.host.request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    await f.host.request({ method: "open", conversationId: other.id, viewId: "main" })
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "sidebar", secondary: true })
    expect((await f.host.request({ method: "bootstrap" }) as Bootstrap).selectedId).toBe(other.id)
    await f.host.request({ method: "send", input: { type: "send", id: "sidebar-send", conversationId: f.owner,
      text: "Keep running after X", items: { model_id: "m", access: "none" } } })
    await until(() => f.calls.includes("start_request"))
    const before = f.calls.length
    expect(await f.host.request({ method: "release_view", conversationId: other.id, viewId: "sidebar" })).toBe(false)
    expect(await f.host.request({ method: "release_view", conversationId: f.owner, viewId: "sidebar" })).toBe(true)
    expect(await f.host.request({ method: "release_view", conversationId: f.owner, viewId: "sidebar" })).toBe(false)
    expect(f.calls.slice(before).some(name => ["cancel_session", "close_runtime", "release_persistent_runtime"].includes(name))).toBe(false)
    expect((await f.host.request({ method: "bootstrap" }) as Bootstrap).activeSends.some(send => send.sendId === "sidebar-send")).toBe(true)
    expect(await f.host.request({ method: "resync", conversationId: f.owner, viewId: "sidebar" })).toBeNull()
    expect((await f.host.request({ method: "resync", conversationId: other.id, viewId: "main" }) as DesktopResync).viewId).toBe("main")
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "reopened", secondary: true })
    const reopened = await f.host.request({ method: "resync", conversationId: f.owner, viewId: "reopened" }) as DesktopResync
    expect(reopened.activities.some(activity => activity.sendId === "sidebar-send" && activity.status === "running")).toBe(true)
    expect(f.calls.filter(name => name === "start_request")).toHaveLength(1)
    expect(f.calls).not.toContain("cancel_session")
  } finally { await f.close() }
}, 20000)

test("same-conversation viewports receive their own render and releasing one keeps the other", async () => {
  const f = await fixture()
  try {
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "one" })
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "two", secondary: true })
    await f.host.request({ method: "send", input: { type: "send", id: "fanout", conversationId: f.owner,
      text: "Both views", items: { model_id: "m", access: "none" } } })
    await until(() => f.calls.includes("start_request"))
    for (const viewId of ["one", "two"]) expect(f.events.some(event => event.type === "render" && event.viewId === viewId
      && event.change.type === "append" && event.change.items.some(item => item.type === "user" && item.inputId === "fanout"))).toBe(true)
    await f.host.request({ method: "release_view", conversationId: f.owner, viewId: "two" })
    expect((await f.host.request({ method: "resync", conversationId: f.owner, viewId: "one" }) as DesktopResync).viewId).toBe("one")
    expect(f.calls).not.toContain("cancel_session")
  } finally { await f.close() }
}, 20000)
