import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import { createDesktopUiState } from "../../package/chat-workspace/src/ui/state.public.js"
import { error, object, isRenderItem } from "../../package/chat-workspace/src/protocol.public.js"
const createState = () => createDesktopUiState({ error, isRenderItem })
import type { PluginHandle, PluginRegistry, SessionEvent } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "../../package/chat-workspace/src/protocol.public.js"

const root = resolve(import.meta.dir, "../..")
const ok = (value: unknown) => ({ value, error: null })
async function until(predicate: () => boolean) {
  for (let i = 0; i < 400; i++) { if (predicate()) return; await Bun.sleep(10) }
  throw Error("Pause fixture timed out")
}

for (const invalidProof of [false, true]) test(`Backend requires correlated native pause proof (invalid=${invalidProof})`, async () => {
  const temporary = await mkdtemp(join(root, ".verify-audit/pause-host-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") }, { error, object })
  const database: PluginHandle = createConversationStore()
  const queue: SessionEvent[] = []
  let wake: (() => void) | undefined
  let sequence = 0
  let pauseId = 0n
  let cancelCalls = 0
  let starts = 0
  let releaseProof!: () => void
  const proofGate = new Promise<void>(resolve => { releaseProof = resolve })
  const emit = (source: string, type: string, data: unknown = {}) => {
    queue.push({ kind: "event", source, type, sequence: ++sequence, timestamp_ms: Date.now(), level: 2, references: [], data })
    wake?.(); wake = undefined
  }
  const session: PluginHandle = { async invoke(name, input) {
    if (name === "map_static_config") return ok({
      model: { url: "http://localhost/v1/responses", protocol_id: "openai_responses" },
    })
    if (name === "build_session_config") return ok({
      model: { url: "http://localhost/v1/responses" }, protocol: {}, tools: {},
      context: {}, runtime: {}, conversation: {},
    })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "parse_event") return ok(input.raw)
    if (name === "stream_event") {
      while (!queue.length) await new Promise<void>(done => { wake = done })
      return ok(queue.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok(true)
    if (name === "start_request") {
      starts++
      emit("sessions_v2", "request_start", { turn_id: 1, loop_id: "loop-fixture" })
    }
    if (name === "pause_session") {
      pauseId = input.command_id as bigint
      emit("sessions_v2", "session_pause_requested", { command_id: pauseId, pause_id: pauseId, loop_id: "loop-fixture" })
      void proofGate.then(() => emit("sessions_v2", "session_paused", {
        command_id: invalidProof ? pauseId + 1n : pauseId, pause_id: pauseId, loop_id: "loop-fixture",
      }))
    }
    if (name === "resume_session") emit("sessions_v2", "session_resumed", {
      command_id: input.command_id, pause_id: pauseId, loop_id: "loop-fixture",
    })
    if (name === "cancel_session") {
      cancelCalls++
      emit("sessions_v2", "cancel_finished", { command_id: input.command_id })
      emit("session_runtime", "command_finished", { command_id: input.command_id, command: name, state: "closed" })
      return ok({ command_id: input.command_id, submitted: true })
    }
    emit("session_runtime", "command_finished", { command_id: input.command_id, command: name })
    return ok({ command_id: input.command_id, state: "streaming", result:
      name === "request_status" ? { turn_id: 1n, model_finished: false, tools_seen: 0n, tools_completed: 0n, next_tool: null }
        : name === "pause_session" || name === "resume_session" ? { changed: true } : null })
  } }
  const model = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [], context_limit: 10000 }
  const catalog: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [model] : model) } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database : capability === "session.runtime" ? session : catalog, error: null }
  } }
  const ui = createState()
  const messages: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => { messages.push(event); ui.receive(event) })
  try {
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    const owner = bootstrap.selectedId
    ui.open(owner, "pause-view")
    await host.request({ method: "open", conversationId: owner, viewId: "pause-view" })
    await host.request({ method: "send", input: { type: "send", id: "pause-send", conversationId: owner, text: "long task", items: { model_id: "m", access: "none" } } })
    await until(() => starts === 1).catch(cause => {
      throw Error("Native start not reached: " + JSON.stringify(messages.filter(event =>
        event.type === "error" || event.type === "activity" || event.type === "status")) + " / " + String(cause))
    })
    await host.request({ method: "pause", conversationId: owner, sendId: "pause-send" })
    expect(ui.activity.running(owner)?.pauseState).toBe("pausing")
    expect(messages.some(event => event.type === "activity" && event.activity.pauseState === "paused")).toBe(false)
    expect(cancelCalls).toBe(0)
    await expect(host.request({ method: "cancel", conversationId: owner })).rejects.toMatchObject({ operation: "cancel" })
    await expect(host.request({ method: "pause", conversationId: owner, sendId: "pause-send" })).rejects.toMatchObject({ operation: "pause" })
    await expect(host.request({ method: "resume", conversationId: owner, sendId: "old-send" })).rejects.toMatchObject({ operation: "resume" })
    releaseProof()
    if (invalidProof) {
      await until(() => messages.some(event => event.type === "error"))
      expect(messages.some(event => event.type === "activity" && event.activity.pauseState === "paused")).toBe(false)
    } else {
      await until(() => ui.activity.running(owner)?.pauseState === "paused")
      const snapshot = await host.request({ method: "bootstrap" }) as Bootstrap
      expect(snapshot.activeSends.find(item => item.sendId === "pause-send")?.pauseState).toBe("paused")
      await expect(host.request({ method: "cancel", conversationId: owner })).rejects.toMatchObject({ operation: "cancel" })
      await host.request({ method: "resume", conversationId: owner, sendId: "pause-send" })
      await until(() => ui.activity.running(owner)?.pauseState === undefined)
      expect(ui.activity.isRunning(owner)).toBe(true)
      expect(starts).toBe(1)
      expect(cancelCalls).toBe(0)
      expect(messages.filter(event => event.type === "error")).toEqual([])
    }
  } finally { releaseProof(); await host.close(); await rm(temporary, { force: true, recursive: true }) }
}, 20000)
