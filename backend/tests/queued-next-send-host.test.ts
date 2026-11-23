import { error, object } from "../../package/chat-workspace/src/protocol.public.js"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import type { PluginHandle, PluginRegistry, SessionEvent } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, DesktopResync, HostEvent } from "../../package/chat-workspace/src/protocol.public.js"

const root = resolve(import.meta.dir, "../..")
const ok = (value: unknown) => ({ value, error: null })
const gate = () => { let release!: () => void; const promise = new Promise<void>(done => { release = done }); return { promise, release } }
async function until(predicate: () => boolean, events: HostEvent[], label: string) {
  for (let i = 0; i < 500; i++) { if (predicate()) return; await Bun.sleep(10) }
  throw Error(label + ": " + JSON.stringify(events.filter(event => event.type === "error")))
}
async function fixture() {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const directory = await mkdtemp(join(root, ".verify-audit/queued-next-")), workspace = join(directory, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(directory, "db"), runtimePath: join(root, "configs/runtimev2.toml") }, { error, object })
  const channels = new Map<string, { events: SessionEvent[]; wake?: () => void; complete: ReturnType<typeof gate> }>()
  const starts: string[] = [], released: string[] = [], configs: Record<string, unknown>[] = []
  let sequence = 0, runtimeNumber = 0
  const emit = (id: string, source: string, type: string, data: unknown = {}) => {
    const channel = channels.get(id)!
    channel.events.push({ kind: "event", sequence: ++sequence, timestamp_ms: Date.now(), source, type,
      data, level: 2, references: source === "provider" ? [{ type: "stream_id", value: "stream-" + id }] : [] })
    channel.wake?.(); channel.wake = undefined
  }
  const session: PluginHandle = { async invoke(name, input) {
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses", protocol_id: "openai_responses" } })
    if (name === "build_session_config") {
      configs.push(structuredClone(input))
      return ok({ model: { url: "http://localhost/v1/responses" }, protocol: {}, tools: {}, runtime: {}, context: {}, conversation: {} })
    }
    if (name === "open_persistent_runtime") {
      const id = String(++runtimeNumber)
      channels.set(id, { events: [], complete: gate() })
      return ok({ runtime_id: BigInt(id), next_command_id: 1n })
    }
    if (name === "parse_event") return ok(input.raw)
    const id = String(input.runtime_id), channel = channels.get(id)
    if (!channel) throw Error("Unknown fixture runtime " + id)
    if (name === "stream_event") {
      while (!channel.events.length) await new Promise<void>(done => { channel.wake = done })
      return ok(channel.events.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") { released.push(id); return ok(true) }
    if (name === "start_request") {
      starts.push(id)
      emit(id, "sessions_v2", "request_start", { turn_id: 1n, loop_id: "loop-" + id })
      emit(id, "sessions_v2", "model_response_started", { turn_id: 1n, loop_id: "loop-" + id, proof: "token_or_tool_call" })
      emit(id, "provider", "content_snapshot", { phase: "request", content: "Reply " + id })
    }
    if (name === "request_status") await channel.complete.promise
    if (name === "complete_request") {
      emit(id, "sessions_v2", "request_finished", { turn_id: 1n })
      emit(id, "sessions_v2", "session_finished", { turn_id: 1n })
    }
    if (name === "close") emit(id, "session_runtime", "command_finished", { command_id: input.command_id, command: name })
    if (name === "cancel_session") {
      channel.complete.release()
      emit(id, "sessions_v2", "cancel_finished", { command_id: input.command_id })
      emit(id, "session_runtime", "command_finished", { command_id: input.command_id, command: name, state: "closed" })
      return ok({ command_id: input.command_id, submitted: true })
    }
    return ok({ command_id: input.command_id, state: name === "complete_request" ? "finished" : "streaming",
      result: name === "request_status" ? { turn_id: 1n, model_finished: true, tools_seen: 0n, tools_completed: 0n, next_tool: null }
        : name === "runtime_terminals" ? [] : null })
  } }
  const model = { model_id: "m", name: "Fixture", provider: "openai", reasoning_efforts: [], context_limit: 10000 }
  const reasoningModel = { ...model, model_id: "reasoning-model", reasoning_efforts: ["low", "high"] }
  const catalog: PluginHandle = { async invoke(name) { return ok(name === "list_models" ? [model, reasoningModel] : model) } }
  const store = createConversationStore(), events: HostEvent[] = []
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "session.runtime" ? session : capability === "database.events" ? store : catalog)
  } }
  const host = await createDesktopHost(config, registry, event => events.push(event))
  const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
  const owner = bootstrap.selectedId
  return { host, owner, events, starts, released, configs,
    modelPath: (id: string) => join(directory, "db/repo", id, "model_active.json"),
    workspace,
    complete(id: string) { channels.get(id)!.complete.release() },
    async close() {
      for (const channel of channels.values()) channel.complete.release()
      try { await host.close() } finally { await rm(directory, { force: true, recursive: true }) }
    } }
}

test("untouched drafts automatically become separate FIFO user Sends/new Sessions after actual EOF", async () => {
  const f = await fixture()
  try {
    await f.host.request({ method: "open", conversationId: f.owner, viewId: "view" })
    await f.host.request({ method: "send", input: { type: "send", id: "first", conversationId: f.owner,
      text: "Original task", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "first Session start")
    await f.host.request({ method: "queue_draft", input: { id: "next-one", conversationId: f.owner, text: "Queued one" } })
    await f.host.request({ method: "queue_draft", input: { id: "next-two", conversationId: f.owner, text: "Queued two" } })
    await f.host.request({ method: "edit_draft", conversationId: f.owner, draftId: "next-one", text: "Edited queued one" })
    expect(f.starts).toEqual(["1"])
    f.complete("1")
    await until(() => f.starts.length === 2, f.events, "automatic new Session for first queued prompt")
    expect(f.released).toContain("1")
    expect(await f.host.request({ method: "draft_queue_list", conversationId: f.owner })).toEqual([
      { type: "intervention", id: "next-two", conversationId: f.owner, text: "Queued two", status: "queued" },
    ])
    await f.host.request({ method: "edit_draft", conversationId: f.owner, draftId: "next-two", text: "Edited queued two" })
    f.complete("2")
    await until(() => f.starts.length === 3, f.events, "automatic new Session for second queued prompt")
    expect(f.released).toContain("2")
    f.complete("3")
    await until(() => f.events.some(event => event.type === "activity" && event.activity.sendId === "next-two"
      && event.activity.status === "completed"), f.events, "third Send completed")
    const snapshot = await f.host.request({ method: "resync", conversationId: f.owner, viewId: "view" }) as DesktopResync
    for (const [id, content] of [["first", "Original task"], ["next-one", "Edited queued one"], ["next-two", "Edited queued two"]]) {
      const rows = snapshot.rows.filter(row => row.type === "user" && row.inputId === id)
      expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ content })
    }
    expect(await f.host.request({ method: "draft_queue_list", conversationId: f.owner })).toEqual([])
    expect(f.starts).toEqual(["1", "2", "3"])
    expect(f.events.some(event => event.type === "draft_confirmed")).toBe(false)
    expect(f.events.filter(event => event.type === "error")).toEqual([])
  } finally { await f.close() }
}, 30000)

test("shutdown with untouched drafts never creates a new Session", async () => {
  const f = await fixture()
  try {
    await f.host.request({ method: "send", input: { type: "send", id: "first", conversationId: f.owner,
      text: "Original", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "start")
    await f.host.request({ method: "queue_draft", input: { id: "unsent", conversationId: f.owner, text: "Do not start during shutdown" } })
    await f.close()
    expect(f.starts).toEqual(["1"])
  } catch (cause) { await f.close(); throw cause }
}, 30000)


// Keep assertion/admission failures visible even if durable shutdown also fails.
// Cleanup is still mandatory and its errors still fail the test.
async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture(), failures: unknown[] = []
  try { await run(f) } catch (cause) { failures.push(cause) }
  try { await f.close() } catch (cause) { failures.push(cause) }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, "Test body and durable shutdown both failed")
}

test("SendMessage-created chat inherits running model/reasoning, not later saved preferences", async () => {
  await withFixture(async f => {
    await f.host.request({ method: "send", input: { type: "send", id: "sender", conversationId: f.owner,
      text: "Delegate", items: { model_id: "reasoning-model", reasoning_effort: "high", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "sender Session start")
    // Persisted preference may change without changing the running Session.
    await writeFile(f.modelPath(f.owner), JSON.stringify({ model_id: "m" }))
    const receipt = await f.host.sendMessage(f.owner, "sender", {
      id: "delegated", conversationId: "new", text: "New task",
    })
    expect(receipt.delivery).toBe("send")
    expect(receipt.conversationId).not.toBe("new")
    expect(JSON.parse(await readFile(f.modelPath(receipt.conversationId), "utf8"))).toEqual({
      model_id: "reasoning-model", reasoning_effort: "high",
    })
    await until(() => f.starts.length === 2, f.events, "inherited Session start")
    expect(f.configs[1]?.model_id).toBe("reasoning-model")
    const current = JSON.stringify(f.configs[1]?.session_current)
    expect(current).toContain(`id hội thoại: ${f.owner}`)
    expect(current).toContain("role: agent")
    expect(current).toContain("New task")
    expect(JSON.stringify(f.configs[0]?.session_current)).not.toContain("role: agent")
  })
}, 30000)

test("SendMessage uses existing target's unsent Composer model/reasoning, not its saved model or sender", async () => {
  await withFixture(async f => {
    const target = await f.host.request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    await writeFile(f.modelPath(target.id), JSON.stringify({ model_id: "reasoning-model", reasoning_effort: "low" }))
    await f.host.request({ method: "open", conversationId: target.id, viewId: "target-composer", secondary: true })
    expect(await f.host.request({ method: "composer_snapshot", conversationId: target.id,
      viewId: "target-composer", items: { model_id: "reasoning-model", reasoning_effort: "high",
        access: "none", filesystem_mode: "workspace_ro_ask", host_loopback: false, read_only_folders: [] } })).toBe(true)
    await f.host.request({ method: "send", input: { type: "send", id: "sender", conversationId: f.owner,
      text: "Delegate", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "sender Session start")
    await f.host.sendMessage(f.owner, "sender", { id: "delegated", conversationId: target.id, text: "Existing task" })
    await until(() => f.starts.length === 2, f.events, "existing target Session start")
    expect(f.configs[1]?.model_id).toBe("reasoning-model")
    expect(JSON.stringify(f.configs[1])).toContain("high")
    expect(JSON.parse(await readFile(f.modelPath(target.id), "utf8"))).toEqual({
      model_id: "reasoning-model", reasoning_effort: "high",
    })
  })
}, 30000)

test("SendMessage to existing chat with no Composer snapshot rejects instead of silently using the default", async () => {
  await withFixture(async f => {
    const target = await f.host.request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    await f.host.request({ method: "send", input: { type: "send", id: "sender", conversationId: f.owner,
      text: "Delegate", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "sender Session start")
    await expect(f.host.sendMessage(f.owner, "sender", {
      id: "missing-snapshot", conversationId: target.id, text: "Must not guess model",
    })).rejects.toMatchObject({ operation: "SendMessage",
      message: expect.stringContaining("Composer selection snapshot") })
    expect(f.starts).toEqual(["1"])
  })
}, 30000)

test("SendMessage-created chat does not invent unsupported reasoning", async () => {
  await withFixture(async f => {
    await f.host.request({ method: "send", input: { type: "send", id: "sender", conversationId: f.owner,
      text: "Delegate", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "sender Session start")
    await f.host.sendMessage(f.owner, "sender", { id: "delegated", conversationId: "new-target", text: "New task" })
    expect(JSON.parse(await readFile(f.modelPath("new-target"), "utf8"))).toEqual({ model_id: "m" })
    await until(() => f.starts.length === 2, f.events, "target Session start")
  })
}, 30000)


test("SendMessage automatic intervention includes its verified sender source", async () => {
  await withFixture(async f => {
    await f.host.request({ method: "send", input: { type: "send", id: "sender", conversationId: f.owner,
      text: "Original user task", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 1, f.events, "sender Session start")
    const receipt = await f.host.sendMessage(f.owner, "sender", {
      id: "tool-input", conversationId: f.owner, text: "Agent note",
    })
    expect(receipt.delivery).toBe("intervention")
    expect(await f.host.request({ method: "draft_queue_list", conversationId: f.owner })).toContainEqual({
      type: "intervention", id: "tool-input", conversationId: f.owner,
      text: `id hội thoại: ${f.owner}\nrole: agent\n\nAgent note`, status: "submitting",
    })
  })
}, 30000)


test("ListConversations includes caller and existing chats only in the caller project, independent of selected UI", async () => {
  await withFixture(async f => {
    const existing = await f.host.request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    const otherProject = join(f.workspace, "..", "other-project")
    await mkdir(otherProject)
    const other = await f.host.request({ method: "create", repositoryPath: otherProject }) as { id: string }
    await f.host.request({ method: "open", conversationId: other.id, viewId: "other-ui" })
    await f.host.request({ method: "send", input: { type: "send", id: "caller-A", conversationId: f.owner,
      text: "A", items: { model_id: "m", access: "none" } } })
    await f.host.request({ method: "send", input: { type: "send", id: "caller-B", conversationId: other.id,
      text: "B", items: { model_id: "m", access: "none" } } })
    await until(() => f.starts.length === 2, f.events, "both caller Sessions started")
    const fromA = await f.host.listConversations(f.owner, "caller-A")
    expect(fromA.currentConversationId).toBe(f.owner)
    expect(fromA.conversations.map(item => item.id).sort()).toEqual([f.owner, existing.id].sort())
    expect(fromA.conversations.find(item => item.id === f.owner)).toMatchObject({ id: f.owner, status: "active" })
    expect(fromA.conversations.find(item => item.id === existing.id)).toMatchObject({ id: existing.id, status: "idle" })
    for (const item of fromA.conversations) expect(item.title.length).toBeGreaterThan(0)
    const fromB = await f.host.listConversations(other.id, "caller-B")
    expect(fromB.currentConversationId).toBe(other.id)
    expect(fromB.conversations).toHaveLength(1)
    expect(fromB.conversations[0]).toMatchObject({ id: other.id, status: "active" })
  })
}, 30000)
