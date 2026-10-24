import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../src/backend/host.public.js"
import { readConfig } from "../src/backend/config.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from "../internal/session/dist/session.public.js"
import type { BootstrapWire, HostEvent } from "../src/protocol.public.js"

const root = resolve(import.meta.dir, "../../..")
const ok = (value: unknown) => ({ value, error: null })
const pending = ["Task A", "Task B", "Task C", "Task D"].map((content, index) =>
  ({ content, status: index === 0 ? "completed" : index === 1 ? "in_progress" : "pending", priority: "high" }))
const completed = pending.map(todo => ({ ...todo, status: "completed" }))
const toolCall = { id: "runtime-todo-call", type: "function",
  function: { name: "todowrite", arguments: JSON.stringify({ todos: completed }) } }
const result = (todos: typeof pending) => ({ role: "tool", tool_call_id: toolCall.id,
  content: JSON.stringify({ version: 1, tool: { type: "function", function: { name: "todowrite" } },
    call_id: toolCall.id, results: [{ ok: true, error: null, value: { metadata: { todos } } }] }),
})
async function until(done: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) { if (done()) return; await Bun.sleep(10) }
  throw Error("Backend TODO integration did not settle")
}

test("real backend restores TODO once per conversation, shares it across Sends, and hides completed state after restart", async () => {
  const audit = join(root, ".verify-audit")
  await mkdir(audit, { recursive: true })
  const temporary = await mkdtemp(join(audit, "backend-runtime-todos-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  const store = createConversationStore()
  let pageReads = 0, sendNumber = 0, turn = 0, handled = false, sequence = 0
  let waiter: (() => void) | undefined
  const queue: SessionEvent[] = [], contexts: string[] = [], notifications: HostEvent[] = []
  const emit = (source: string, type: string, data: unknown = {}) => {
    queue.push({ kind: "event", source, type, data, sequence: ++sequence,
      timestamp_ms: Date.now(), level: 2, references: [] })
    waiter?.(); waiter = undefined
  }
  const status = () => ({ turn_id: BigInt(turn), model_finished: true,
    tools_seen: sendNumber === 2 && turn === 1 ? 1n : 0n,
    tools_completed: sendNumber === 2 && turn === 1 && handled ? 1n : 0n,
    next_tool: sendNumber === 2 && turn === 1 && !handled
      ? { tool_index: 0n, ready: true, tool_call: toolCall } : null })
  const session: PluginHandle = { async invoke(name, input) {
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config") return ok({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") { sendNumber++; turn = 0; handled = false
      return ok({ runtime_id: 1n, next_command_id: 1n }) }
    if (name === "parse_event") return ok(input.raw)
    if (name === "stream_event") {
      while (!queue.length) await new Promise<void>(resolve => { waiter = resolve })
      return ok(queue.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok(null)
    if (name === "set_runtime_context") contexts.push(String(input.runtime_context))
    if (name === "start_request") { turn++; emit("sessions_v2", "request_start", { turn_id: turn }) }
    if (name === "approve_tool") {
      handled = true
      emit("sessions_v2", "tool_call", { call_id: toolCall.id, tool_call: toolCall })
      emit("sessions_v2", "tool_result", { call_id: toolCall.id, result: result(completed) })
    }
    emit("session_runtime", "command_finished", { command_id: input.command_id, command: name })
    return ok({ command_id: input.command_id,
      state: name === "complete_request" && !(sendNumber === 2 && turn === 1) ? "finished" : "completed",
      result: name === "runtime_terminals" ? [] : ["request_status", "approve_tool"].includes(name) ? status() : null })
  } }
  const model = { model_id: "m", provider: "openai", name: "Fixture", reasoning_efforts: [] }
  const catalog: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [model] : model) } }
  const database: PluginHandle = { invoke(name, input) {
    if (name === "read_event_page") pageReads++
    return store.invoke(name, input)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "session.runtime" ? session : capability === "database.events" ? database : catalog)
  } }
  let host = await createDesktopHost(config, registry, event => notifications.push(event))
  const send = async (owner: string, id: string) => {
    await host.request({ method: "send", input: { type: "send", id, text: "Continue", conversationId: owner,
      items: { model_id: "m", access: "none" } } })
    await until(() => notifications.some(event => event.type === "activity" && event.activity.sendId === id
      && event.activity.status !== "running"))
    expect(notifications.filter(event => event.type === "error")).toEqual([])
    await Bun.sleep(10) // Host releases its per-owner Send fence in finally.
  }
  try {
    const owner = (await host.request({ method: "bootstrap" }) as BootstrapWire).selectedId
    const location = { directory: join(config.databaseRoot, basename(workspace), owner), file: "conversation.db" }
    for (const [index, data] of [{ call_id: toolCall.id, tool_call: toolCall }, { call_id: toolCall.id, result: result(pending) }].entries()) {
      const appended = await store.invoke("append", { ...location, event: { kind: "event", source: "sessions_v2",
        type: index === 0 ? "tool_call" : "tool_result", data, sequence: index + 1,
        timestamp_ms: index + 1, level: 2, references: [] } })
      if (appended.error !== null) throw appended.error
    }
    await send(owner, "cold")
    expect(pageReads).toBe(1)
    expect(contexts[0]).toContain(JSON.stringify(pending))
    await send(owner, "warm-complete")
    expect(pageReads).toBe(1)
    expect(contexts[1]).toBe(contexts[0])
    expect(contexts[2]).toBe("")
    await host.close()
    host = await createDesktopHost(config, registry, event => notifications.push(event))
    await send(owner, "restarted")
    expect(pageReads).toBe(2)
    expect(contexts.at(-1)).toBe("")
  } finally { await host.close(); await rm(temporary, { recursive: true, force: true }) }
}, 20000)
