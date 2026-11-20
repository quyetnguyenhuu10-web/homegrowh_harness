import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from
  "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const ok = (value: unknown) => ({ error: null, value })
const until = async (predicate: () => boolean) => {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw Error("Native Send completion did not settle")
}

test("an empty native EOF emits a real error + failed activity and releases the owner for the next Send", async () => {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temp = await mkdtemp(join(root, ".verify-audit", "empty-reply-"))
  const workspace = join(temp, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace,
    runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temp, "db") })
  let runtimeNumber = 0
  let sequence = 0
  const channels = new Map<string, { frames: SessionEvent[]; wake?: () => void }>()
  const emit = (id: string, source: string, type: string, data: unknown = {}) => {
    const channel = channels.get(id)!
    channel.frames.push({ kind: "event", sequence: ++sequence, timestamp_ms: Date.now(),
      source, type, data, level: 2,
      references: source === "provider" ? [{ type: "stream_id", value: `stream-${id}` }] : [] })
    channel.wake?.(); channel.wake = undefined
  }
  const session: PluginHandle = { async invoke(name, args) {
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config") return ok({ model: { url: "http://localhost/v1/responses" }, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") {
      const id = String(++runtimeNumber)
      channels.set(id, { frames: [] })
      return ok({ runtime_id: BigInt(id), next_command_id: 1n })
    }
    if (name === "parse_event") return ok(args.raw)
    const id = String(args.runtime_id)
    const channel = channels.get(id)
    if (!channel) throw Error("Native runtime was not allocated")
    if (name === "stream_event") {
      while (!channel.frames.length)
        await new Promise<void>(done => { channel.wake = done })
      return ok(channel.frames.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok({ released: true })
    if (name === "start_request") {
      emit(id, "sessions_v2", "request_start", { turn_id: 1n })
      if (runtimeNumber > 1)
        emit(id, "provider", "content_snapshot", { phase: "request", content: "Reply from second Send" })
    }
    if (name === "complete_request") {
      emit(id, "sessions_v2", "request_finished", { turn_id: 1n })
      emit(id, "sessions_v2", "session_finished", { turn_id: 1n })
    }
    if (name === "close") emit(id, "session_runtime", "command_finished", { command_id: args.command_id })
    return ok({ command_id: args.command_id,
      state: name === "complete_request" ? "finished" : "completed",
      result: name === "runtime_terminals" ? [] : name === "request_status"
        ? { turn_id: 1n, model_finished: true, tools_seen: 0n, tools_completed: 0n, next_tool: null } : null })
  } }
  const selectedModel = { model_id: "m", provider: "openai", name: "Mock", reasoning_efforts: [] }
  const model: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [selectedModel] : selectedModel) } }
  const store = createConversationStore()
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "session.runtime" ? session
      : capability === "database.events" ? store : model)
  } }
  const emitted: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => emitted.push(event))
  try {
    const { selectedId: owner } = await host.request({ method: "bootstrap" }) as Bootstrap
    await host.request({ method: "open", conversationId: owner, viewId: "visible" })
    const send = (id: string) => host.request({ method: "send", input: { type: "send", id,
      conversationId: owner, text: id, items: { model_id: "m", access: "none" },
    } })
    expect(await send("empty-native-answer")).toMatchObject({ accepted: true })
    await until(() => emitted.some(event => event.type === "activity"
      && event.activity.sendId === "empty-native-answer" && event.activity.status === "failed"))
    const failures = emitted.filter((event): event is Extract<HostEvent, { type: "error" }> =>
      event.type === "error" && event.conversationId === owner)
    expect(failures.at(-1)?.error).toMatchObject({ source: "chat_workspace", type: "empty_response",
      operation: "complete_send" })
    expect(emitted.some(event => event.type === "activity"
      && event.activity.sendId === "empty-native-answer" && event.activity.status === "completed")).toBe(false)
    // The old Host left a stale runtime ID after release and could never
    // hand off failed Session RAM. The second native Send proves cleanup.
    expect(await send("valid-native-answer")).toMatchObject({ accepted: true })
    await until(() => emitted.some(event => event.type === "activity"
      && event.activity.sendId === "valid-native-answer" && event.activity.status === "completed"))
    const snapshot = await host.request({ method: "resync", conversationId: owner, viewId: "visible" }) as {
      rows: { type: string; content?: string }[]
    }
    expect(snapshot.rows.some(row => row.type === "reply" && row.content === "Reply from second Send")).toBe(true)
  } finally {
    await host.close()
    await rm(temp, { recursive: true, force: true })
  }
}, 25_000)
