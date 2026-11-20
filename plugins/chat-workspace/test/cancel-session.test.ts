import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const ok = (value: unknown) => ({ value, error: null })
async function until(predicate: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw Error("Cancel Session integration timed out")
}

test("Desktop Cancel uses UI conversation ID, calls native once, updates one demo-style row and restores it from SQLite", async () => {
  const audit = join(root, ".verify-audit")
  await mkdir(audit, { recursive: true })
  const temporary = await mkdtemp(join(audit, "desktop-cancel-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  const database: PluginHandle = createConversationStore()
  const queue: SessionEvent[] = []
  let resume: (() => void) | undefined
  let sequence = 0
  let cancelCalls = 0
  let requestStarted = false
  let cancelId: number | bigint = 0
  let releaseNativeStart!: () => void
  const nativeStartGate = new Promise<void>(done => { releaseNativeStart = done })
  let releaseCancel!: () => void
  const cancelGate = new Promise<void>(done => { releaseCancel = done })
  const emit = (source: string, type: string, data: unknown) => {
    queue.push({ kind: "event", source, type, sequence: ++sequence,
      timestamp_ms: Date.now(), level: 2, references: [], data })
    resume?.(); resume = undefined
  }
  const session: PluginHandle = { async invoke(name, input) {
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config") return ok({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "parse_event") return ok(input.raw)
    if (name === "stream_event") {
      while (!queue.length) await new Promise<void>(done => { resume = done })
      return ok(queue.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok(true)
    if (name === "cancel_session") {
      cancelCalls++
      cancelId = input.command_id as bigint
      // Simulate a busy native command receiver: the Cancel request has an
      // allocated ID but neither ACK nor native cancel_started exists yet.
      await nativeStartGate
      emit("sessions_v2", "cancel_started", { command_id: cancelId })
      void cancelGate.then(() => {
        // This mirrors a remote provider's native Request error during a user Stop.
        // Its nested cancelled cause MUST NOT turn a successful native Cancel
        // into a provider error banner or a failed Send.
        emit("sessions_v2", "request_failed", { turn_id: 1, error: {
          source: "sessions_v2", operation: "request", type: "dependency_error",
          message: "Provider request could not be completed", data: [], causes: [{
            source: "sessions_v2", operation: "request", type: "dependency_error",
            message: "Response request failed",
            data: [{ model: "mock-provider/default", phase: "response_request" }], causes: [{
              source: "model_protocol", operation: "request", type: "cancelled",
              message: "Request cancellation was requested", data: [], causes: [],
            }],
          }],
        } })
        emit("sessions_v2", "cancel_finished", { command_id: cancelId })
        emit("session_runtime", "command_finished", { command_id: cancelId, command: "cancel_session", state: "closed" })
        return undefined
      })
      return ok({ command_id: cancelId, submitted: true })
    }
    if (name === "start_request") {
      requestStarted = true
      emit("sessions_v2", "request_start", { turn_id: 1 })
    }
    const status = { turn_id: 1n, model_finished: false, tools_seen: 0n, tools_completed: 0n, next_tool: null }
    emit("session_runtime", "command_finished", { command_id: input.command_id, command: name })
    return ok({ command_id: input.command_id, state: "completed", result: name === "request_status" ? status : name === "runtime_terminals" ? [] : null })
  } }
  const model = { model_id: "m", provider: "openai", name: "Fixture",
    reasoning_efforts: [], context_limit: 10000 }
  const catalog: PluginHandle = { async invoke(name) {
    return ok(name === "list_models" ? [model] : model)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database
      : capability === "session.runtime" ? session : catalog, error: null }
  } }
  const ui = createDesktopUiState()
  const messages: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => {
    messages.push(event)
    ui.receive(event)
  }, undefined, undefined)
  try {
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    const owner = bootstrap.selectedId
    const other = await host.request({ method: "create", repositoryPath: workspace }) as { id: string }
    const current = ui.open(owner, "before-cancel")
    await host.request({ method: "open", conversationId: owner, viewId: "before-cancel" })
    await host.request({ method: "send", input: { type: "send", id: "send-cancel-fixture",
      conversationId: owner, text: "long task", items: { model_id: "m", access: "none" } } })
    await until(() => messages.some(e => e.type === "status"
      && e.conversationId === owner && e.text === "Đang gọi mô hình"))
    // A native-correlated Cancel row is only possible after registration.
    // Preflight cancellation has its own test and must not fabricate an ID.
    await until(() => requestStarted)
    await expect(host.request({ method: "cancel", conversationId: other.id }))
      .rejects.toMatchObject({ operation: "cancel" })
    expect(cancelCalls).toBe(0)
    expect(await host.request({ method: "cancel", conversationId: owner }))
      .toEqual({ accepted: true, sendId: "send-cancel-fixture" })
    expect(await host.request({ method: "cancel", conversationId: owner }))
      .toEqual({ accepted: true, sendId: "send-cancel-fixture" })
    await until(() => current.buffer.snapshot().some(r => r.type === "tool"
      && r.name === "cancel" && r.payload.status === "running"))
    expect(cancelCalls).toBe(1)
    const startingRow = current.buffer.snapshot().find(r => r.type === "tool" && r.name === "cancel")
    expect(startingRow?.id).toBe(`cancel:${owner}:send-cancel-fixture:${String(cancelId)}`)
    expect(current.buffer.snapshot().filter(r => r.type === "tool" && r.name === "cancel")).toHaveLength(1)
    expect(messages.some(e => e.type === "status" && e.conversationId === owner
      && e.text === "Đang đóng phiên")).toBe(true)
    // No fake native finish or second Cancel was manufactured while its
    // command delivery was delayed. The live row stays visible by ID.
    expect(startingRow).toMatchObject({ payload: { status: "running" },
      lifecycle: { status: "running" } })
    releaseNativeStart()
    await until(() => messages.some(e => e.type === "render" && e.conversationId === owner
      && e.change.type === "update" && e.change.id === startingRow?.id))
    releaseCancel()
    await until(() => messages.some(e => e.type === "activity"
      && e.activity.conversationId === owner && e.activity.status === "completed"))
    const rows = current.buffer.snapshot().filter(r => r.type === "tool" && r.name === "cancel")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: startingRow!.id,
      payload: { status: "completed" }, lifecycle: { status: "completed" } })
    expect(ui.activity.isRunning(owner)).toBe(false)
    const file = { directory: join(config.databaseRoot, basename(workspace), owner), file: "conversation.db" }
    const saved = await database.invoke("read_all", file)
    expect(saved.error).toBeNull()
    const cancelEvents = (saved.value as SessionEvent[])
      .filter(e => e.source === "sessions_v2" && e.type.startsWith("cancel_"))
    expect(cancelEvents.map(e => e.type)).toEqual(["cancel_started", "cancel_finished"])
    // Session RAM is checkpointed at EOF, including Cancel. The renderer's
    // failed-send retraction is presentation-only; it does not rewrite history.
    expect((saved.value as SessionEvent[]).filter(e => e.type === "user_message")).toHaveLength(1)
    expect((saved.value as SessionEvent[]).filter(e => e.type === "session_config")).toHaveLength(1)
    expect((saved.value as SessionEvent[]).filter(e => e.type === "request_failed")).toHaveLength(1)
    // Swapping owners must not evict the completed RAM timeline just because
    // the visible 240-row viewport now belongs to another conversation.
    ui.open(other.id, "other-owner")
    await host.request({ method: "open", conversationId: other.id, viewId: "other-owner" })
    const restored = ui.open(owner, "restored")
    await host.request({ method: "open", conversationId: owner, viewId: "restored" })
    expect(restored.buffer.snapshot().filter(r => r.type === "tool" && r.name === "cancel"))
      .toEqual(rows)
    expect(messages.filter(e => e.type === "error")).toEqual([])
  } finally {
    releaseNativeStart()
    releaseCancel()
    await host.close()
    await rm(temporary, { force: true, recursive: true })
  }
}, 20000)
