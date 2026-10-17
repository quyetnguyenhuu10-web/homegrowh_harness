import { readFile } from "node:fs/promises"
import { normalize_error } from "@hh/error-contract"
import type { HHError } from "@hh/error-contract"
import type { ChatInput, ChatRenderItem, ConversationActivityEvent } from "../protocol.js"
import { createSessionApi, type PluginRegistry, type PluginHandle, type SessionEvent } from "../../package/session/dist/session.public.js"
import { createToolEventDispatcher, type TerminalInbox, type ToolRow } from "../../package/event_dispatcher/dist/dispatcher.public.js"
import { error, isRenderItem, object, type Bootstrap, type DesktopRequest, type HostEvent, type Model } from "../protocol.js"
import { accessOptions, tokenProfile, type DesktopConfig } from "./config.js"
import { readCatalog, createConversation, type ConversationOwner } from "./catalog.js"
import { acquireAccess, saveAccess } from "./access.js"
import { createTranscript, userRowId } from "./transcript.js"
import { createHistoryPaging } from "./paging.js"
import { projectHistory } from "./history.js"
import { terminalCommand } from "./terminal.js"

export async function invoke(plugin: PluginHandle, name: string, input: Record<string, unknown>) {
  const result = await plugin.invoke(name, input)
  if (result.error !== null) throw result.error
  return result.value
}
export async function resolvePlugin(registry: PluginRegistry, capability: string) {
  const result = await registry.resolve(capability)
  if (result.error !== null) throw result.error
  return result.value
}
function model(value: unknown): value is Model {
  return object(value) && typeof value.model_id === "string" && typeof value.name === "string"
    && typeof value.provider === "string" && Array.isArray(value.reasoning_efforts)
    && value.reasoning_efforts.every((effort: unknown) => typeof effort === "string")
}

/** Host boundary composition only. Session owns all request/tool orchestration.
 * emit() is a Message Hub outbox owned by the bootstrap, never a UI callback.
 */
export async function createDesktopHost(config: DesktopConfig, registry: PluginRegistry,
  emit: (event: HostEvent) => void, terminal?: { inbox: TerminalInbox; endpoint: string; address: string }) {
  const database = await resolvePlugin(registry, "database.events")
  const modelPlugin = await resolvePlugin(registry, "session.model")
  const sessionPlugin = await resolvePlugin(registry, "session.runtime")
  const modelsRaw = await invoke(modelPlugin, "list_models", { runtime_config_path: config.runtimePath })
  const activeRaw = await invoke(modelPlugin, "get_active_model", { runtime_config_path: config.runtimePath })
  if (!Array.isArray(modelsRaw) || !modelsRaw.every(model) || !model(activeRaw)) throw error("bootstrap", "Invalid Session model catalog")
  // Credential locators stay in the backend; UI only receives menu fields.
  const models = modelsRaw.map(item => ({ model_id: item.model_id, provider: item.provider, name: item.name,
    context_limit: item.context_limit, reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort }))
  const choices = await accessOptions(config.runtimePath)
  const toolDocument: unknown = JSON.parse(await readFile(`${config.root}/host/desktop/lib/tool_status/tool_status.json`, "utf8"))
  const tokenDocument: unknown = JSON.parse(await readFile(`${config.root}/host/desktop/lib/parse_token/src/token.json`, "utf8"))
  const protocols: unknown = JSON.parse(await readFile(config.protocolPath, "utf8"))
  const owners = new Map((await readCatalog(config.databaseRoot)).map(owner => [owner.id, owner]))
  let selectedId = config.conversationId
  if (selectedId === "auto") {
    // Opening the Desktop without --conversation resumes a known owner.
    // Never create a fresh conversation just because the app was launched:
    // unrelated, incomplete directories must not prevent opening the UI.
    const samePath = (left: string, right: string) => process.platform === "win32"
      ? left.toLowerCase() === right.toLowerCase() : left === right
    const existing = [...owners.values()].find(owner => samePath(owner.repositoryPath, config.workspace))
      ?? owners.values().next().value
    selectedId = existing?.id ?? "new"
  }
  if (selectedId === "new" || !owners.has(selectedId)) {
    const created = await createConversation(config.databaseRoot, config.workspace, selectedId)
    owners.set(created.id, created); selectedId = created.id
  }
  const active = new Map<string, string>()
  const tasks = new Set<Promise<void>>()
  const sends = new Map<string, { fingerprint: string; activity: ConversationActivityEvent }>()
  const streams = new Map<string, ReturnType<typeof createTranscript>>()
  const runtimes = new Map<string, number | bigint>()
  const selectedNetworks = new Map<string, "none" | "internet_client">()
  let closing = false
  type View = { owner: string; id: string; paging: ReturnType<typeof createHistoryPaging>;
    loading: boolean; pending: { row: ChatRenderItem; initial: boolean }[] }
  let view: View | null = null
  const ownerFor = (id: string) => {
    const owner = owners.get(id)
    if (!owner) throw error("conversation", "Unknown conversation owner", [{ conversationId: id }])
    return owner
  }
  const report = (cause: unknown, conversationId?: string): HHError => {
    const failure = normalize_error(cause, { source: "desktop", operation: "host" })
    emit({ type: "error", conversationId, error: failure }); return failure
  }
  const render = (owner: string, row: ChatRenderItem, initial = false) => {
    if (!view || view.owner !== owner) return
    if (view.loading) { view.pending.push({ row, initial }); return }
    const loaded = view.paging.ids().includes(row.id ?? "")
    if (!loaded && (!initial || !view.paging.atTail())) return
    if (initial) view.paging.live(row)
    emit({ type: "render", conversationId: owner, viewId: view.id, change: initial
      ? { type: "append", items: [row] } : { type: "update", id: row.id ?? "", item: row } })
  }
  const toolRow = (owner: string, row: ToolRow, initial = false) => {
    if (!isRenderItem(row)) throw error("render", "Tool projection is invalid")
    render(owner, row, initial)
  }
  const dispatcher = createToolEventDispatcher({ document: toolDocument, database,
    protocolRegistryPath: config.protocolPath,
    locateConversation: id => ({ directory: ownerFor(id).directory, file: "conversation.db" }),
    ui: {
      bufferFor: owner => view?.owner === owner ? {
        snapshot: () => view?.owner === owner ? view.paging.ids().map(id => ({ id })) : [],
        update: (_id, row) => toolRow(owner, row),
      } : null,
      onToolReady: (owner, row) => toolRow(owner, row, true),
    }, onError: cause => report(cause),
  })
  if (terminal) dispatcher.connectTerminal(terminal.inbox)
  const catalog = () => [...owners.values()].map(({ id, repositoryPath, title }) => ({ id, repositoryPath, title }))
  const load = async (owner: ConversationOwner): Promise<ChatRenderItem[]> => {
    const input = { directory: owner.directory, file: "conversation.db" }
    const events = await invoke(database, "read_all", input)
    if (!Array.isArray(events)) throw error("history", "Database did not return event history")
    const tools = await dispatcher.restore(owner.id)
    const rows = projectHistory(owner.id, events, tools, toolDocument)
    const indexed = new Map(rows.map(row => [row.id, row]))
    // Live fragments may precede their first DB snapshot when opening a chat.
    for (const [key, stream] of streams) if (key.startsWith(`${owner.id}\0`))
      for (const row of stream.rows()) indexed.set(row.id, row)
    return [...indexed.values()]
  }
  const registryWithOwnership: PluginRegistry = {
    async resolve(capability) {
      const result = await registry.resolve(capability)
      if (result.error || capability !== "session.runtime") return result
      const handle = result.value
      return { error: null, value: { async invoke(name, input) {
        const reply = await handle.invoke(name, input)
        if (name === "open_persistent_runtime" && reply.error === null && object(reply.value)
          && (typeof reply.value.runtime_id === "bigint" || typeof reply.value.runtime_id === "number")
          && typeof input.terminal_owner_id === "string") runtimes.set(input.terminal_owner_id, reply.value.runtime_id)
        if (name === "close_runtime" && reply.error === null)
          for (const [owner, runtimeId] of runtimes) if (runtimeId === input.runtime_id) runtimes.delete(owner)
        return reply
      } } }
    },
  }
  const activity = (conversationId: string, sendId: string, status: ConversationActivityEvent["status"]) => {
    const saved = sends.get(sendId)
    const event = { conversationId, sendId, status }
    if (saved) saved.activity = event
    emit({ type: "activity", activity: event })
  }
  const runSend = async (owner: ConversationOwner, input: ChatInput) => {
    if (typeof input.items.model_id !== "string" || typeof input.items.access !== "string") throw error("send", "Missing selections")
    const choice = choices.find(value => value.id === input.items.access)
    if (!choice) throw error("send", "Unknown access selection")
    await saveAccess(owner.repositoryFile, owner.repositoryPath, choice, config.nativeExecutable)
    selectedNetworks.set(owner.id, choice.network_access)
    render(owner.id, { type: "user", id: userRowId(owner.id, input.id), inputId: input.id, content: input.text }, true)
    const mapped = await invoke(sessionPlugin, "map_static_config", { workspace_path: owner.repositoryPath,
      runtime_config_path: config.runtimePath, model_id: input.items.model_id })
    if (!object(mapped) || !object(mapped.model) || typeof mapped.model.url !== "string") throw error("send", "Session model has no URL")
    const profile = tokenProfile(protocols, mapped.model.url)
    const transcript = createTranscript(tokenDocument)
    transcript.validateProfile(profile)
    streams.set(`${owner.id}\0${input.id}`, transcript)
    const buffer = dispatcher.sessionBuffer(owner.id, input.id)
    const api = createSessionApi({ registry: registryWithOwnership, workspace_path: owner.repositoryPath,
      runtime_config_path: config.runtimePath, conversation_db_directory: config.databaseRoot,
      protocol_registry_path: config.protocolPath, access_options: choices,
      terminal_delta: terminal && { endpoint: terminal.endpoint, address: terminal.address },
      acquire_access: ({ repository_file }) => acquireAccess(repository_file,
        owner.repositoryPath, choice, config.nativeExecutable),
      context_prompt: config.context(owner.repositoryPath),
    })
    let failure: unknown
    try {
      await api.send({ type: "send", id: input.id, text: input.text, conversation_id: owner.id,
        items: { model_id: input.items.model_id, access: input.items.access,
          ...(typeof input.items.reasoning_effort === "string" ? { reasoning_effort: input.items.reasoning_effort } : {}) } }, {
        push(...events: SessionEvent[]) {
          // A presentation/parser failure must not lose the raw event: this
          // handoff is synchronous and does not wait for the database lane.
          const cursor = buffer.push(...events)
          for (const event of events) {
            // Presentation is delivered before awaiting SQLite writes.
            for (const row of transcript.consume(owner.id, input.id, event, profile)) render(owner.id, row, true)
            if (event.source === "sessions_v2" && event.type === "request_start")
              emit({ type: "status", conversationId: owner.id, text: "Đang gọi mô hình" })
            if (event.source === "provider" && object(event.data) && typeof event.data.response === "string")
              emit({ type: "status", conversationId: owner.id, text: event.data.response === "reasoning" ? "Đang suy nghĩ"
                : event.data.response === "tool" ? "Đang dùng công cụ"
                : event.data.response === "content" ? "Đang trả lời" : "Đang gọi mô hình" })
          }
          return cursor
        },
      })
    } catch (cause) { failure = cause }
    try { await dispatcher.flush(owner.id) } catch (cause) {
      if (failure !== undefined) throw { ...error("send", "Session and durable delivery failed"), causes: [
        normalize_error(failure, { source: "desktop", operation: "send" }),
        normalize_error(cause, { source: "desktop", operation: "persist" }),
      ] }
      throw cause
    } finally {
      for (const row of transcript.finish()) render(owner.id, row)
      streams.delete(`${owner.id}\0${input.id}`)
    }
    if (failure !== undefined) throw failure
    if (owner.title === "Cuộc trò chuyện mới") owner.title = input.text.trim().slice(0, 100)
    emit({ type: "catalog", conversations: catalog() })
  }
  return {
    async request(request: DesktopRequest): Promise<unknown> {
      if (closing) throw error("request", "Desktop is closing")
      if (request.method === "bootstrap") return { conversations: catalog(), models, accessOptions: choices,
        selectedId, activeModelId: activeRaw.model_id, activeSends: [...sends.values()].map(send => send.activity)
          .filter(event => event.status === "running") } satisfies Bootstrap
      if (request.method === "open") {
        const owner = ownerFor(request.conversationId)
        const next: View = { owner: owner.id, id: request.viewId, paging: createHistoryPaging(() => load(owner)), loading: true, pending: [] }
        view = next; selectedId = owner.id
        try {
          const change = await next.paging.open()
          if (view === next) emit({ type: "render", conversationId: owner.id, viewId: next.id, change })
        } finally {
          next.loading = false
          if (view === next) for (const update of next.pending) render(owner.id, update.row, update.initial)
          next.pending.length = 0
        }
        return true
      }
      if (request.method === "create") {
        const owner = await createConversation(config.databaseRoot, request.repositoryPath)
        owners.set(owner.id, owner)
        emit({ type: "catalog", conversations: catalog() })
        return { id: owner.id, repositoryPath: owner.repositoryPath }
      }
      if (request.method === "page") {
        const target = view
        if (!target || target.owner !== request.conversationId || target.id !== request.viewId) return false
        target.loading = true
        try {
          const change = await target.paging.page(request.page)
          if (view === target) emit({ type: "render", conversationId: target.owner, viewId: target.id, change })
        } finally {
          target.loading = false
          if (view === target) for (const update of target.pending) render(target.owner, update.row, update.initial)
          target.pending.length = 0
        }
        return true
      }
      if (request.method !== "send") throw error("request", "Unsupported Desktop request")
      const input = request.input, owner = ownerFor(input.conversationId ?? "")
      const fingerprint = JSON.stringify([owner.id, input.text, input.items])
      const previous = sends.get(input.id)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw error("send", "Send ID was reused with another payload")
        return { accepted: true, sendId: input.id }
      }
      if (active.has(owner.id)) throw error("send", "Conversation already has an active Send")
      sends.set(input.id, { fingerprint, activity: { conversationId: owner.id, sendId: input.id, status: "running" } })
      active.set(owner.id, input.id)
      activity(owner.id, input.id, "running")
      emit({ type: "status", conversationId: owner.id, text: "Đang gọi mô hình" })
      const task = runSend(owner, input).then(() => activity(owner.id, input.id, "completed"), cause => {
        report(cause, owner.id); activity(owner.id, input.id, "failed")
      }).finally(() => {
        active.delete(owner.id); tasks.delete(task)
        emit({ type: "status", conversationId: owner.id, text: "" })
      })
      tasks.add(task)
      return { accepted: true, sendId: input.id }
    },
    async close() {
      closing = true
      const failures: HHError[] = []
      // The Session owns its reader/command allocator. Let its current Send
      // finish and release the access lease before tearing down resident state.
      await Promise.allSettled(tasks)
      const terminalOwners = new Set<string>()
      for (const [runId, send] of sends) {
        const owner = send.activity.conversationId
        if (dispatcher.nativeCommands(owner, runId).length) terminalOwners.add(owner)
      }
      for (const id of terminalOwners) {
        try {
          const owner = ownerFor(id)
          const network = selectedNetworks.get(id)
          if (network === undefined) throw error("close", "Owned terminal has no selected network policy")
          const value = await terminalCommand(owner, config.nativeExecutable, config.runtimePath, network,
            { operation: "terminal_shutdown" }, terminal && { endpoint: terminal.endpoint, address: terminal.address })
          if (!object(value) || value.stopped !== true) throw error("close", "Terminal runtime did not confirm cleanup")
          if (terminal) await dispatcher.dispatchTerminal(id, terminal.inbox)
        } catch (cause) { failures.push(report(cause, id)) }
      }
      await dispatcher.dispose()
      for (const runtimeId of runtimes.values()) {
        try { await invoke(sessionPlugin, "close_runtime", { runtime_id: runtimeId }) }
        catch (cause) { failures.push(report(cause)) }
      }
      if (failures.length) throw { ...error("close", "Desktop resources did not close cleanly"), causes: failures }
    },
  }
}
