import { readFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { normalize_error, is_hh_error } from "@hh/error-contract"
import type { HHError } from "@hh/error-contract"
import type { ActiveModelSelection, ChatInput, ChatRenderItem, ConversationActivityEvent,
  ExtensionDeployApproval, FilesystemMode, WorkspaceAccessApproval } from "../protocol.public.js"
import { createSessionApi, type PluginRegistry, type PluginHandle, type SessionEvent, type RuntimeState } from "../../internal/session/dist/session.public.js"
import { createToolEventDispatcher, toolRowId, type TerminalInbox, type ToolRow } from "../../internal/event_dispatcher/dist/dispatcher.public.js"
import { error, filesystemModes, isRenderItem, object, type BootstrapWire, type DesktopRequest, type HostEvent, type Model } from "../protocol.public.js"
import { accessOptions, tokenProfile, type DesktopConfig } from "./config.js"
import { readCatalog, createConversation, renameConversation, removeConversation, type ConversationOwner } from "./catalog.js"
import { acquireAccess, readAccess, saveAccess, readFilesystemMode, saveFilesystemMode,
  readHostLoopback, saveHostLoopback } from "./access.js"
import { createTranscript, userRowId } from "./transcript.js"
import { createIndexedHistoryPaging, PAGE_SIZE } from "./paging.js"
import { createSessionRowRam } from "./session_row_ram.js"
import { cancelRow, pendingCancelRow, summaryRow } from "./history.js"
import { createDisplayProjection, displayPayloadTypes, isDisplayTool, isDisplayEvent, type DisplayTerminalChange } from "./display_projection.js"
import { terminalCommand } from "./terminal.js"
import { restoreRuntimeState } from "./runtime_state_restore.js"
import { sessionCurrentFromInput } from "./session_current_from_input.js"
import { contextUsageFromEvent } from "./context_usage.js"
import { readActiveModel, validateActiveModel, writeActiveModel } from "./active_model.js"
import { createExtensionModelRegistry } from "./model_registration.public.js"
import { createCachedModelHandle } from "./model_catalog_cache.js"
import { uploadImage, readImageAsset, checkSendImages } from "./image_assets.js"
import { extensionControl } from "./extension_control.js"
import { createInterventionQueue } from "./intervention_queue.js"
import { commitInterventionProof } from "./intervention_proof.js"
import type { McpManager } from "../../../../lib/mcp-workspace/index.js"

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

/** Chat Workspace package composition. Session owns request/tool orchestration.
 * emit() is a direct callback into the package-owned Renderer transport, never a Hub outbox.
 */
export async function createDesktopHost(config: DesktopConfig, registry: PluginRegistry,
  emit: (event: HostEvent) => void, terminal?: { inbox: TerminalInbox; endpoint: string; address: string },
  mcp?: McpManager) {
  // Public capability handles are the only production and fixture dependency path.
  const database = await resolvePlugin(registry, "database.events")
  const modelPlugin = await resolvePlugin(registry, "session.model")
  const sessionPlugin = await resolvePlugin(registry, "session.runtime")
  const readStaticModels = async (): Promise<Model[]> => {
    const latest: unknown = await invoke(modelPlugin, "list_models", { runtime_config_path: config.runtimePath })
    if (!Array.isArray(latest) || !latest.every(model))
      throw error("list_models", "Session returned an invalid model catalog")
    // Do not retain a mutable array owned by the model plugin.
    return structuredClone(latest)
  }
  let modelsRaw = await readStaticModels()
  const activeRaw = await invoke(modelPlugin, "get_active_model", { runtime_config_path: config.runtimePath })
  if (!model(activeRaw)) throw error("bootstrap", "Invalid active Session model")
  // Credential locators stay in the backend; UI only receives menu fields.
  const staticModels = modelsRaw.map(item => ({ model_id: item.model_id, provider: item.provider, name: item.name,
    context_limit: item.context_limit, reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort,
    multimodal: item.multimodal }))
  const extensionModels = createExtensionModelRegistry(url => tokenProfile(protocols, url).vendor)
  let models = [...staticModels]
  let modelsFingerprint = JSON.stringify(models)
  let modelRevision = 0
  let modelCatalogToken = randomUUID()
  let modelConfigTail = Promise.resolve()
  const reloadModels = async (refreshStatic = false) => {
    // The model plugin is consulted once per app lifetime, unless the Host
    // explicitly requests a refresh. Extension install/uninstall only needs to
    // merge its RAM-owned definitions with this stable static snapshot.
    if (refreshStatic) {
      modelsRaw = await readStaticModels()
    }
    const staticCatalog = modelsRaw.map(item => ({ model_id: item.model_id, provider: item.provider, name: item.name,
      context_limit: item.context_limit, reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort,
      multimodal: item.multimodal }))
      .filter(item => !extensionModels.owns(item.model_id))
    const owned = extensionModels.entries().map(({ model: item }) => ({
      model_id: item.model_id, provider: tokenProfile(protocols, item.active_endpoint).vendor,
      name: item.name, context_limit: item.context_limit,
      reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort, multimodal: item.multimodal,
    }))
    const next = [...staticCatalog, ...owned]
    const fingerprint = JSON.stringify(next)
    if (fingerprint !== modelsFingerprint) {
      models = next
      modelsFingerprint = fingerprint
      modelCatalogToken = randomUUID()
      emit({ type: "model_catalog", models, revision: ++modelRevision, modelCatalogToken })
    }
    return { models, revision: modelRevision }
  }
  const modelConfig = <T>(fn: () => Promise<T>): Promise<T> => {
    const task = modelConfigTail.then(fn)
    modelConfigTail = task.then(() => undefined, () => undefined)
    return task
  }
  const choices = await accessOptions(config.runtimePath)
  const toolDocument: unknown = JSON.parse(await readFile(`${config.root}/package/chat-workspace/lib/tool_status/tool_status.json`, "utf8"))
  const payloadTypes = displayPayloadTypes(toolDocument)
  const tokenDocument: unknown = JSON.parse(await readFile(`${config.root}/package/chat-workspace/lib/parse_token/src/token.json`, "utf8"))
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
  const runtimeStates = new Map<string, RuntimeState>()
  type ActiveControl = { sendId: string; requested: boolean; cancel?: () => Promise<void>;
    enqueueUserMessage?: (inputId: string, content: string) => Promise<unknown>;
    ready: Promise<void>; resolveReady(): void }
  const controls = new Map<string, ActiveControl>()
  const interventionQueue = createInterventionQueue((conversationId, drafts) =>
    emit({ type: "draft_queue", conversationId, drafts }))
  let interventionEventSequence = 0n
  const nextInterventionEventSequence = () => {
    const now = BigInt(Date.now())
    interventionEventSequence = now > interventionEventSequence ? now : interventionEventSequence + 1n
    return interventionEventSequence
  }
  const workspaceApprovals = new Map<string, {
    approval: WorkspaceAccessApproval; rowId: string; resolve(allow: boolean): void; signal: AbortSignal;
    abort(): void
  }>()
  const extensionApprovals = new Map<string, {
    approval: ExtensionDeployApproval; resolve(allow: boolean): void; signal: AbortSignal; abort(): void
  }>()
  const finishExtensionApproval = (requestId: string, allow: boolean) => {
    const pending = extensionApprovals.get(requestId)
    if (!pending) return false
    extensionApprovals.delete(requestId)
    pending.signal.removeEventListener("abort", pending.abort)
    pending.resolve(allow)
    emit({ type: "extension_deploy_resolved", conversationId: pending.approval.conversationId, requestId })
    return true
  }
  const rejectExtensionApprovals = (conversationId?: string, sendId?: string) => {
    for (const [id, pending] of extensionApprovals) {
      if (conversationId !== undefined && pending.approval.conversationId !== conversationId) continue
      if (sendId !== undefined && pending.approval.sendId !== sendId) continue
      finishExtensionApproval(id, false)
    }
  }
  const finishWorkspaceApproval = (requestId: string, allow: boolean) => {
    const pending = workspaceApprovals.get(requestId)
    if (!pending) return false
    workspaceApprovals.delete(requestId)
    pending.signal.removeEventListener("abort", pending.abort)
    pending.resolve(allow)
    if (closing || controls.get(pending.approval.conversationId)?.requested || pending.signal.aborted) {
      void sessionRows.get(pending.approval.conversationId, pending.rowId).then(row => {
        if (row?.type === "tool" && row.lifecycle?.status === "running")
          return render(pending.approval.conversationId, {
            ...row, payload: { ...row.payload, status: "cancelled" },
            lifecycle: { ...row.lifecycle, status: "completed", finishedAtMs: Date.now() },
          })
      }).catch(cause => { report(cause, pending.approval.conversationId) })
    }
    emit({ type: "workspace_access_resolved", conversationId: pending.approval.conversationId, requestId })
    return true
  }
  const rejectWorkspaceApprovals = (conversationId?: string, sendId?: string) => {
    for (const [id, pending] of workspaceApprovals) {
      if (conversationId !== undefined && pending.approval.conversationId !== conversationId) continue
      if (sendId !== undefined && pending.approval.sendId !== sendId) continue
      finishWorkspaceApproval(id, false)
    }
  }
  const tasks = new Set<Promise<void>>()
  const sends = new Map<string, { fingerprint: string; activity: ConversationActivityEvent }>()
  const statuses = new Map<string, string>()
  const usages = new Map<string, { used: number; limit: number }>()
  const deliveryIssues = new Map<string, { pending: number; failure: HHError }>()
  const deliveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const deliveryAttempts = new Map<string, number>()
  const effectiveStatus = (owner: string) => {
    return statuses.get(owner) ?? ""
  }
  const publishStatus = (conversationId: string, text: string) => {
    statuses.set(conversationId, text)
    emit({ type: "status", conversationId, text: effectiveStatus(conversationId) })
  }
  const streams = new Map<string, ReturnType<typeof createTranscript>>()
  // Four real backend worker threads, one chronological buffer per conversation.
  // Session active/DB are data sources, not competing row-order authorities.
  // Native completion clears Session ownership in place, without moving rows.
  const sessionRows = createSessionRowRam()
  const rememberedRows = (owner: string): Promise<ChatRenderItem[]> => sessionRows.rows(owner)
  // Lightweight row identity registry for the synchronous event dispatcher;
  // this contains no row content and is not a second timeline or RAM buffer.
  const knownRowIds = new Map<string, Set<string>>()
  const idsFor = (owner: string) => {
    let ids = knownRowIds.get(owner)
    if (!ids) { ids = new Set(); knownRowIds.set(owner, ids) }
    return ids
  }
  const runtimes = new Map<string, number | bigint>()
  const selectedNetworks = new Map<string, "none" | "internet_client">()
  const modelWrites = new Map<string, Promise<void>>()
  const volatileSelections = new Map<string, ActiveModelSelection>()
  const accessWrites = new Map<string, Promise<void>>()
  const sendTasks = new Map<string, Promise<void>>()
  const deleting = new Set<string>()
  const requestCounts = new Map<string, number>()
  const pendingRequests = new Set<Promise<unknown>>()
  let closing = false
  type View = { owner: string; id: string; paging: ReturnType<typeof createIndexedHistoryPaging>;
    loading: boolean; pending: { row: ChatRenderItem; initial: boolean }[] }
  let view: View | null = null
  const ownerFor = (id: string) => {
    const owner = owners.get(id)
    if (!owner) throw error("conversation", "Unknown conversation owner", [{ conversationId: id }])
    return owner
  }
  const locationFor = (id: string) => {
    const owner = ownerFor(id)
    return { directory: owner.directory, file: owner.databaseFile }
  }
  const defaultModel = validateActiveModel({ model_id: activeRaw.model_id,
    ...(activeRaw.reasoning_effort === undefined
      ? (activeRaw.reasoning_efforts[0] === undefined ? {} : { reasoning_effort: activeRaw.reasoning_efforts[0] })
      : { reasoning_effort: activeRaw.reasoning_effort }) }, models)
  const saveModel = (owner: ConversationOwner, selection: ActiveModelSelection): Promise<void> => {
    const valid = validateActiveModel(selection, models)
    if (extensionModels.owns(valid.model_id)) {
      volatileSelections.set(owner.id, valid)
      return Promise.resolve()
    }
    volatileSelections.delete(owner.id)
    // Model changes can arrive while an earlier disk write is pending.
    // Keep the user's order per conversation; do not let a slow old write win.
    const previous = modelWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).catch(() => undefined)
      .then(() => writeActiveModel(owner.directory, valid))
    modelWrites.set(owner.id, pending)
    void pending.finally(() => {
      if (modelWrites.get(owner.id) === pending) modelWrites.delete(owner.id)
    }).catch(() => undefined)
    return pending
  }
  const openModel = async (owner: ConversationOwner): Promise<ActiveModelSelection> => {
    await modelWrites.get(owner.id)
    const volatile = volatileSelections.get(owner.id)
    if (volatile && models.some(item => item.model_id === volatile.model_id)) return volatile
    // Legacy conversations may have persisted Codex selections before the
    // migration to extension-owned models. Accept them only while their
    // extension is actually installed; never write new extension choices.
    let stored: ActiveModelSelection | null
    try { stored = await readActiveModel(owner.directory, models) }
    catch (cause) {
      // Keep legacy Codex selection on disk if the extension is not installed.
      // It can become valid again when the user installs the extension.
      // Do not mask corruption or invalid selections for unrelated models.
      const saved: unknown = JSON.parse(await readFile(`${owner.directory}/model_active.json`, "utf8"))
      if (!object(saved) || typeof saved.model_id !== "string"
        || !saved.model_id.startsWith("codex/") || !extensionModels.owns(saved.model_id))
        throw cause
      return defaultModel
    }
    if (stored !== null) return models.some(item => item.model_id === stored.model_id) ? stored : defaultModel
    await saveModel(owner, defaultModel)
    return defaultModel
  }
  const persistAccess = async (owner: ConversationOwner, choice: (typeof choices)[number]): Promise<void> => {
    const previous = accessWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).then(() =>
      saveAccess(owner.repositoryFile, owner.repositoryPath, choice, config.nativeExecutable))
    accessWrites.set(owner.id, pending)
    try { await pending }
    finally { if (accessWrites.get(owner.id) === pending) accessWrites.delete(owner.id) }
  }
  const persistFilesystemMode = async (owner: ConversationOwner, mode: FilesystemMode): Promise<void> => {
    if (!(filesystemModes as readonly string[]).includes(mode))
      throw error("set_filesystem_mode", "Unknown filesystem mode")
    const previous = accessWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).then(() =>
      saveFilesystemMode(owner.repositoryFile, owner.repositoryPath, mode, config.nativeExecutable))
    accessWrites.set(owner.id, pending)
    try { await pending }
    finally { if (accessWrites.get(owner.id) === pending) accessWrites.delete(owner.id) }
  }
  const persistHostLoopback = async (owner: ConversationOwner, enabled: boolean): Promise<void> => {
    if (typeof enabled !== "boolean") throw error("set_host_loopback", "Invalid localhost permission")
    const previous = accessWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).then(() =>
      saveHostLoopback(owner.repositoryFile, owner.repositoryPath, enabled, config.nativeExecutable))
    accessWrites.set(owner.id, pending)
    try { await pending }
    finally { if (accessWrites.get(owner.id) === pending) accessWrites.delete(owner.id) }
  }
  const report = (cause: unknown, conversationId?: string): HHError => {
    const failure = normalize_error(cause, { source: "desktop", operation: "host" })
    emit({ type: "error", conversationId, error: failure }); return failure
  }
  const publishCommitted = (owner: string, row: ChatRenderItem, initial = false) => {
    const target = view
    if (!target || target.owner !== owner) return
    if (target.loading) { target.pending.push({ row, initial }); return }
    const loaded = target.paging.ids().includes(row.id ?? "")
    if (!loaded && (!initial || !target.paging.atTail())) return
    if (initial) target.paging.live(row)
    emit({ type: "render", conversationId: owner, viewId: target.id, change: initial
      ? { type: "append", items: [row] } : { type: "update", id: row.id ?? "", item: row } })
  }
  const render = (owner: string, row: ChatRenderItem, initial = false): Promise<void> => {
    if (row.id) idsFor(owner).add(row.id)
    // Worker ACK commits into authoritative RAM before the renderer sees it.
    // Calling sites which stream native events remain nonblocking.
    const committed = sessionRows.remember(owner, row).then(current => publishCommitted(owner, current, initial))
    void committed.catch(cause => { report(cause, owner) })
    return committed
  }
  const toolRow = (owner: string, row: ToolRow, initial = false) => {
    if (!isRenderItem(row)) throw error("render", "Tool projection is invalid")
    // Host may already have inserted the consent placeholder. Native's later
    // snapshot updates that same identity rather than appending a second row.
    const alreadyRendered = row.name === "RequestWorkspaceAccess"
      && idsFor(owner).has(row.id)
    void render(owner, row, initial && !alreadyRendered)
  }
  const dispatcher = createToolEventDispatcher({ document: toolDocument, database,
    protocolRegistryPath: config.protocolPath,
    locateConversation: locationFor,
    ui: {
      // Background Sessions must keep their tool timeline in RAM even when
      // another conversation owns the visible Chat viewport.
      bufferFor: owner => view?.owner === owner || sessionRows.isActive(owner) || idsFor(owner).size > 0 ? {
        snapshot: () => [...idsFor(owner)].map(id => ({ id })),
        update: (_id, row) => toolRow(owner, row),
      } : null,
      onToolReady: (owner, row) => toolRow(owner, row, true),
    },
    liveProjection: true,
    onError: (cause, owner) => report(cause, owner),
    onPersistence(owner, pending, failure) {
      if (failure !== null) {
        deliveryIssues.set(owner, { pending, failure })
        emit({ type: "persistence", conversationId: owner, issue: { pending, failure } })
        // Explicit owner retry point. A failed append is never ACKed; retries
        // use its stable delivery ID and therefore cannot duplicate DB events.
        if (failure.type !== "timeout" && !deliveryTimers.has(owner) && !closing) {
          const attempt = deliveryAttempts.get(owner) ?? 0
          deliveryAttempts.set(owner, attempt + 1)
          const delay = Math.min(15000, 500 * 2 ** Math.min(attempt, 5))
          const timer = setTimeout(() => {
            deliveryTimers.delete(owner)
            if (!closing) void dispatcher.flush(owner).catch(() => {
              // The lane already published its original error and schedules
              // the next bounded retry through onPersistence.
            })
          }, delay)
          deliveryTimers.set(owner, timer)
        }
      } else {
        if (!deliveryIssues.has(owner)) return
        deliveryIssues.delete(owner)
        deliveryAttempts.delete(owner)
        const timer = deliveryTimers.get(owner)
        if (timer) clearTimeout(timer)
        deliveryTimers.delete(owner)
        emit({ type: "persistence", conversationId: owner, issue: null })
        // Rehydrate any rows committed while the Renderer lost focus.
        emit({ type: "resync_required" })
      }
    },
  })
  if (terminal) dispatcher.connectTerminal(terminal.inbox)
  const catalog = () => [...owners.values()].map(({ id, repositoryPath, title }) => ({ id, repositoryPath, title }))
  const displaySyncs = new Map<string, Promise<void>>()
  const syncDisplayCache = async (owner: ConversationOwner): Promise<void> => {
    const input = locationFor(owner.id)
    const readTerminal = async (terminalId: string, commandId: number) => {
      const value = await invoke(database, "read_terminal_stream", { ...input,
        terminal_id: terminalId, command_id: commandId })
      if (!object(value) || typeof value.ansiBase64 !== "string" || typeof value.completed !== "boolean")
        throw error("history", "Database returned invalid terminal history")
      return { ansiBase64: value.ansiBase64, completed: value.completed }
    }
    const projection = (initial: boolean) => createDisplayProjection(owner.id, toolDocument, {
      tool: async identity => {
        if (initial) return null
        const result = await invoke(database, "read_display_cache_tool", { ...input, ...identity })
        if (result === null) return null
        if (!isDisplayTool(result)) throw error("history", "Malformed indexed tool metadata")
        return result
      },
      row: async id => {
        if (initial) return null
        const result = await invoke(database, "read_display_cache_row", { ...input, row_id: id })
        if (result === null) return null
        if (!isRenderItem(result)) throw error("history", "Malformed indexed display row")
        return result
      },
      terminal: readTerminal,
    })
    // A fully indexed log never uses read_all again for ordinary append-only
    // changes. Historical edits explicitly invalidate the checkpoint and
    // require one rebuild; the original event log is never modified here.
    for (;;) {
      const delta = await invoke(database, "read_display_cache_delta", { ...input, limit: 256, payload_types: payloadTypes })
      if (!object(delta) || !Array.isArray(delta.events) || !Array.isArray(delta.terminals)
        || typeof delta.mode !== "string" || typeof delta.cached_position !== "string"
        || typeof delta.mutation_epoch !== "string" || typeof delta.cached_terminal_revision !== "string"
        || typeof delta.terminal_revision !== "string" || typeof delta.latest_position !== "string")
        throw error("history", "Invalid incremental history checkpoint")
      if (delta.mode === "missing" || delta.mode === "rebuild") {
        const snapshot = await invoke(database, "read_display_cache_version", input)
        if (!object(snapshot) || typeof snapshot.source_revision !== "string"
          || typeof snapshot.mutation_epoch !== "string" || typeof snapshot.terminal_revision !== "string")
          throw error("history", "Missing source history version")
        // Seed only the derived checkpoint; bounded deltas rebuild history
        // in order. No whole-history read or raw event mutation is needed.
        await invoke(database, "replace_display_cache", { ...input, revision: snapshot.source_revision,
          rows: [], tools: [], through_position: "0",
          mutation_epoch: snapshot.mutation_epoch, terminal_revision: "0" })
        continue
      }
      if (delta.mode !== "delta") throw error("history", "Unknown display cache checkpoint mode")
      if (delta.cached_revision === delta.source_revision
        && delta.cached_terminal_revision === delta.terminal_revision) return
      const builder = projection(false)
      const sourceEvents: unknown[] = delta.events
      for (const event of sourceEvents) {
        if (!isDisplayEvent(event)) throw error("history", "Invalid incremental event")
        await builder.event(event)
      }
      const terminalChanges: DisplayTerminalChange[] = []
      for (const change of delta.terminals) {
        if (!object(change) || typeof change.terminal_id !== "string"
          || typeof change.command_id !== "number" || typeof change.revision !== "string")
          throw error("history", "Invalid terminal cache mutation")
        terminalChanges.push({ terminal_id: change.terminal_id,
          command_id: change.command_id, revision: change.revision })
      }
      for (const change of terminalChanges) await builder.terminal(change)
      const built = builder.changes()
      const lastEvent: unknown = delta.events.at(-1)
      const through = object(lastEvent) && (typeof lastEvent.row_position === "bigint"
        || typeof lastEvent.row_position === "number") ? String(lastEvent.row_position) : delta.cached_position
      await invoke(database, "apply_display_cache_delta", { ...input,
        expected_position: delta.cached_position, through_position: through,
        mutation_epoch: delta.mutation_epoch,
        expected_terminal_revision: delta.cached_terminal_revision,
        through_terminal_revision: terminalChanges.at(-1)?.revision ?? delta.cached_terminal_revision,
        event_count: delta.events.length, terminal_count: terminalChanges.length,
        rows: built.rows, tools: built.tools })
    }
  }
  const ensureDisplayCache = (owner: ConversationOwner): Promise<void> => {
    const existing = displaySyncs.get(owner.id)
    if (existing) return existing
    const promise = syncDisplayCache(owner)
    displaySyncs.set(owner.id, promise)
    void promise.finally(() => {
      if (displaySyncs.get(owner.id) === promise) displaySyncs.delete(owner.id)
    }).catch(() => undefined)
    return promise
  }
  const readDisplayPage = async (owner: ConversationOwner,
    direction: "latest" | "older" | "newer", anchorId?: string) => {
    await ensureDisplayCache(owner)
    const args = {
      ...locationFor(owner.id), direction, limit: PAGE_SIZE,
      ...(anchorId === undefined ? {} : { anchor_id: anchorId }),
    }
    let raw = await invoke(database, "read_display_cache_page", args)
    // A new event may commit after the durable checkpoint and before the
    // page SELECT. Catch up the observed suffix once; if the writer continues,
    // the returned page is an explicit consistent prefix and pending live
    // render updates are merged after the page batch.
    if (object(raw) && raw.caught_up === false) {
      await ensureDisplayCache(owner)
      raw = await invoke(database, "read_display_cache_page", args)
    }
    if (!object(raw) || !Array.isArray(raw.rows)
      || typeof raw.has_older !== "boolean" || typeof raw.has_newer !== "boolean")
      throw error("history", "Invalid display page projection")
    const rows: ChatRenderItem[] = []
    const ordinals: bigint[] = []
    const entries: unknown[] = raw.rows
    for (const item of entries) {
      if (!object(item) || !isRenderItem(item.row) || item.id !== item.row.id)
        throw error("history", "Invalid display row identity")
      rows.push(item.row)
      if (typeof item.ordinal !== "string" || !/^[0-9]+$/.test(item.ordinal))
        throw error("history", "Invalid display row ordinal")
      ordinals.push(BigInt(item.ordinal))
    }
    // The DB page warms the SAME ordered backend RAM buffer as native events.
    // Existing resident row IDs win over stale durable snapshots.
    await sessionRows.restoreRows(owner.id, rows, direction, ordinals)
    for (const row of rows) if (row.id) idsFor(owner.id).add(row.id)
    return { rows, has_older: raw.has_older, has_newer: raw.has_newer }
  }
  const cachedModelPlugin = createCachedModelHandle(modelPlugin, () => modelsRaw, config.runtimePath)
  const registryWithOwnership: PluginRegistry = {
    async resolve(capability) {
      if (capability === "session.model") return { error: null, value: cachedModelPlugin }
      const result = await registry.resolve(capability)
      if (result.error) return result
      if (capability !== "session.runtime") return result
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
    const event: ConversationActivityEvent = { conversationId, sendId, status,
      ...(status === "running" && saved?.activity.startedAtMs !== undefined
        ? { startedAtMs: saved.activity.startedAtMs, prompt: saved.activity.prompt } : {}) }
    if (saved) saved.activity = event
    emit({ type: "activity", activity: event })
  }
  const runSend = async (owner: ConversationOwner, input: ChatInput) => {
    if (typeof input.items.model_id !== "string" || typeof input.items.access !== "string") throw error("send", "Missing selections")
    const choice = choices.find(value => value.id === input.items.access)
    if (!choice) throw error("send", "Unknown access selection")
    await saveModel(owner, { model_id: input.items.model_id,
      ...(typeof input.items.reasoning_effort === "string"
        ? { reasoning_effort: input.items.reasoning_effort } : {}) })
    await persistAccess(owner, choice)
    const mode = typeof input.items.filesystem_mode === "string"
      ? input.items.filesystem_mode as FilesystemMode
      : await readFilesystemMode(owner.repositoryFile, owner.repositoryPath)
    if (!(filesystemModes as readonly string[]).includes(mode))
      throw error("send", "Unknown filesystem mode")
    await persistFilesystemMode(owner, mode)
    if (input.items.host_loopback !== undefined && typeof input.items.host_loopback !== "boolean")
      throw error("send", "Invalid localhost permission")
    // Per-Send permission is persisted before Session registration and captured
    // immutably for the native policy; later selector changes cannot widen it.
    const hostLoopback = input.items.host_loopback === undefined
      ? await readHostLoopback(owner.repositoryFile, owner.repositoryPath)
      : input.items.host_loopback
    await persistHostLoopback(owner, hostLoopback)
    selectedNetworks.set(owner.id, choice.network_access)
    render(owner.id, { type: "user", id: userRowId(owner.id, input.id), inputId: input.id,
      content: input.text, ...(input.images?.length ? { images: input.images } : {}) }, true)
    const provided = extensionModels.get(input.items.model_id)
    if (extensionModels.owns(input.items.model_id) && !provided)
      throw error("send", "Extension owning the selected model is not installed")
    const override = provided && { ...provided, compaction_prompt_path: `${config.root}/COMPACTION.md` }
    const mapped = await invoke(sessionPlugin, "map_static_config", { workspace_path: owner.repositoryPath,
      runtime_config_path: config.runtimePath, model_id: input.items.model_id,
      ...(override ? { model_override: override } : {}) })
    if (!object(mapped) || !object(mapped.model) || typeof mapped.model.url !== "string") throw error("send", "Session model has no URL")
    const profile = tokenProfile(protocols, mapped.model.url)
    const current = sessionCurrentFromInput(input, profile.vendor)
    // Restore cold tool state from canonical stored events only; never
    // reconstruct provider history from UI rows or replace active RAM.
    if (!runtimeStates.has(owner.id)) runtimeStates.set(owner.id, await restoreRuntimeState(
      cursor => invoke(database, "read_event_page", { ...locationFor(owner.id), ...cursor }),
    ))
    const transcript = createTranscript(tokenDocument)
    transcript.validateProfile(profile)
    streams.set(`${owner.id}\0${input.id}`, transcript)
    const buffer = dispatcher.sessionBuffer(owner.id, input.id)
    const api = createSessionApi({ registry: registryWithOwnership, runtime_states: runtimeStates, workspace_path: owner.repositoryPath,
      runtime_config_path: config.runtimePath, conversation_db_directory: config.databaseRoot,
      protocol_registry_path: config.protocolPath, access_options: choices,
      session_current: current,
      filesystem_mode: mode,
      host_loopback: hostLoopback,
      on_user_message_request_accepted: proof => commitInterventionProof(interventionQueue, proof,
        { conversationId: owner.id, sendId: input.id, modelId: input.items.model_id as string,
          provider: profile.vendor }, {
          render: (conversationId, row) => render(conversationId, row, true),
          follow: event => { buffer.push(event) },
          persistenceError: cause => { report(cause, owner.id) },
          nextSequence: nextInterventionEventSequence,
        }),
      request_workspace_access: async request => {
        const control = controls.get(owner.id)
        if (closing || !control || control.sendId !== input.id || control.requested || request.signal.aborted)
          return false
        if (workspaceApprovals.has(request.requestId))
          throw error("workspace_access", "Duplicate workspace approval identity")
        const approval: WorkspaceAccessApproval = {
          requestId: request.requestId, conversationId: owner.id,
          sendId: input.id, toolCallId: request.toolCallId, path: request.path,
          ...(request.reason ? { reason: request.reason } : {}),
        }
        // approve_tool has not run yet, so native tool_snapshot is not emitted.
        // Seed the exact native-correlated row NOW; without it the renderer's
        // inline ToolGroupScroll has no place to show consent controls.
        const rowId = toolRowId(owner.id, input.id, String(request.turnId), request.toolCallId)
        if (!idsFor(owner.id).has(rowId)) void render(owner.id, {
          id: rowId, type: "tool", name: "RequestWorkspaceAccess", callId: request.toolCallId,
          payload: { status: "running", path: request.path },
          lifecycle: { status: "running", startedAtMs: Date.now() },
        }, true)
        return new Promise<boolean>(resolve => {
          const abort = () => { finishWorkspaceApproval(request.requestId, false) }
          workspaceApprovals.set(request.requestId, { approval, rowId, resolve, signal: request.signal, abort })
          request.signal.addEventListener("abort", abort, { once: true })
          if (request.signal.aborted || closing || controls.get(owner.id)?.requested) abort()
          else emit({ type: "workspace_access_requested", approval })
        })
      },
      request_extension_deploy: async request => {
        const control = controls.get(owner.id)
        if (closing || !control || control.sendId !== input.id || control.requested || request.signal.aborted)
          return false
        if (extensionApprovals.has(request.requestId))
          throw error("extension_deploy", "Duplicate deploy approval identity")
        const approval: ExtensionDeployApproval = {
          requestId: request.requestId, conversationId: owner.id,
          sendId: input.id, toolCallId: request.toolCallId,
          extensionId: request.extensionId, install: request.install,
        }
        return new Promise<boolean>(resolve => {
          const abort = () => { finishExtensionApproval(request.requestId, false) }
          extensionApprovals.set(request.requestId, { approval, resolve, signal: request.signal, abort })
          request.signal.addEventListener("abort", abort, { once: true })
          if (request.signal.aborted || closing || controls.get(owner.id)?.requested) abort()
          else emit({ type: "extension_deploy_requested", approval })
        })
      },
      extension_control: extensionControl,
      terminal_delta: terminal && { endpoint: terminal.endpoint, address: terminal.address },
      mcp: mcp?.route,
      acquire_access: ({ repository_file, selected_host_loopback }) => acquireAccess(repository_file,
        owner.repositoryPath, choice, config.nativeExecutable, selected_host_loopback),
      context_prompt: config.context(owner.repositoryPath),
      ...(override ? { model_override: { ...override,
        provider: tokenProfile(protocols, provided.active_endpoint).vendor } } : {}),
    })
    const summaryRows = new Map<string, ChatRenderItem>()
    let failure: unknown
    try {
      await api.send({ type: "send", id: input.id, text: input.text, images: input.images,
        conversation_id: owner.id,
        items: { model_id: input.items.model_id, access: input.items.access,
          ...(typeof input.items.reasoning_effort === "string" ? { reasoning_effort: input.items.reasoning_effort } : {}) } }, {
        push(...events: SessionEvent[]) {
          // A presentation/parser failure must not lose the raw event: this
          // handoff is synchronous and does not wait for the database lane.
          const cursor = buffer.push(...events)
          for (const event of events) {
            if (event.source === "sessions_v2" && event.type === "mcp_error" && object(event.data) && is_hh_error(event.data.error))
              report(event.data.error, owner.id)
            const summary = summaryRow(owner.id, input.id, event)
            if (summary) {
              const previous = summaryRows.get(summary.id!)
              const row = summaryRow(owner.id, input.id, event, previous)!
              summaryRows.set(row.id!, row)
              render(owner.id, row, !previous)
            }
            const cancellation = cancelRow(owner.id, input.id, event)
            if (cancellation) {
              const previous = cancellation.id ? cancelRows.get(cancellation.id) : undefined
              if (previous?.type === "tool" && previous.lifecycle && cancellation.lifecycle)
                cancellation.lifecycle.startedAtMs = previous.lifecycle.startedAtMs
              if (cancellation.id) cancelRows.set(cancellation.id, cancellation)
              // An allocated command already has its own pending row. Append
              // only when that event was the first observable signal.
              render(owner.id, cancellation, !previous)
              if (event.type === "cancel_started")
                publishStatus(owner.id, "Đang đóng phiên")
              else publishStatus(owner.id, "")
            }
            const usage = contextUsageFromEvent(event)
            if (usage !== null) {
              usages.set(owner.id, usage)
              emit({ type: "context_usage", conversationId: owner.id, usage })
            }
            // Presentation is delivered before awaiting SQLite writes.
            for (const row of transcript.consume(owner.id, input.id, event, profile)) render(owner.id, row, true)
            if (event.source === "sessions_v2" && event.type === "request_start")
              publishStatus(owner.id, "Đang gọi mô hình")
            if (!controls.get(owner.id)?.requested
              && event.source === "provider" && object(event.data) && typeof event.data.response === "string")
              publishStatus(owner.id, event.data.response === "reasoning" ? "Đang suy nghĩ"
                : event.data.response === "tool" ? "Đang dùng công cụ"
                : event.data.response === "content" ? "Đang trả lời" : "Đang gọi mô hình")
          }
          return cursor
        },
      }, sessionControl => {
        if (sessionControl.conversationId !== owner.id)
          throw error("cancel", "Session control owner does not match conversation", [
            { expected: owner.id, actual: sessionControl.conversationId },
          ])
        const control = controls.get(owner.id)
        if (!control || control.sendId !== input.id) throw error("cancel", "Session control belongs to another Send")
        control.cancel = () => sessionControl.cancel(commandId => {
          const row = pendingCancelRow(owner.id, input.id, commandId)
          const previous = cancelRows.get(row.id!)
          if (previous) return
          cancelRows.set(row.id!, row)
          render(owner.id, row, true)
          publishStatus(owner.id, "Đang đóng phiên")
        })
        control.enqueueUserMessage = sessionControl.enqueueUserMessage
        control.resolveReady()
        // Cancel may be requested before native control registration. Always
        // use the owner wrapper so the allocated native command ID receives
        // the same visible Cancel row as an ordinary Stop click.
        if (control.requested) void control.cancel().catch(cause => report(cause, owner.id))
      })
    } catch (cause) { failure = cause }
    finally {
      rejectWorkspaceApprovals(owner.id, input.id)
      rejectExtensionApprovals(owner.id, input.id)
    }
    // Session completion is a RAM/native fact, never an SQLite commit. The
    // dispatcher already owns a durable retry queue and reports its own
    // persistence problems without altering the active Send's lifecycle.
    void dispatcher.flush(owner.id).catch(() => {
      // onPersistence/onError is the explicit durable failure notification.
    })
    for (const row of transcript.finish()) render(owner.id, row)
    streams.delete(`${owner.id}\0${input.id}`)
    if (failure !== undefined) throw failure
    if (owner.title === "Cuộc trò chuyện mới") owner.title = input.text.trim().slice(0, 100)
    emit({ type: "catalog", conversations: catalog() })
  }
  const cancelRows = new Map<string, Extract<ChatRenderItem, { type: "tool" }>>()
  const requestCancel = (conversationId: string) => {
    ownerFor(conversationId)
    const control = controls.get(conversationId)
    if (!control) throw error("cancel", "No active Session for this conversation", [{ conversationId }])
    if (!control.requested) {
      control.requested = true
      control.resolveReady()
      rejectWorkspaceApprovals(conversationId, control.sendId)
      rejectExtensionApprovals(conversationId, control.sendId)
      if (control.cancel) void control.cancel().catch(cause => report(cause, conversationId))
    }
    return { accepted: true, sendId: control.sendId }
  }
  const handleRequest = async (request: DesktopRequest): Promise<unknown> => {
      if (closing) throw error("request", "Desktop is closing")
      if (request.method === "draft_queue_list") {
        ownerFor(request.conversationId)
        return interventionQueue.list(request.conversationId)
      }
      if (request.method === "queue_draft") {
        const owner = ownerFor(request.input.conversationId ?? "")
        const sendId = active.get(owner.id)
        if (!sendId || controls.get(owner.id)?.requested)
          throw error("queue_draft", "Conversation has no active Session accepting drafts")
        return interventionQueue.add(request.input, owner.id, sendId)
      }
      if (request.method === "remove_draft") {
        ownerFor(request.conversationId)
        const sendId = active.get(request.conversationId)
        if (!sendId) throw error("remove_draft", "Draft Session has finished")
        return { removed: interventionQueue.remove(request.conversationId, request.draftId, sendId) }
      }
      if (request.method === "confirm_draft") {
        ownerFor(request.conversationId)
        const control = controls.get(request.conversationId)
        if (!control || control.requested || active.get(request.conversationId) !== control.sendId)
          throw error("confirm_draft", "Conversation has no active native Session")
        const confirmed = interventionQueue.beginConfirm(request.conversationId, request.draftId, control.sendId)
        if (confirmed.alreadySubmitting) return { accepted: true, draftId: confirmed.draft.id }
        try {
          await control.ready
          if (controls.get(request.conversationId) !== control || control.requested || !control.enqueueUserMessage)
            throw error("confirm_draft", "Native Session is no longer accepting the draft")
          await control.enqueueUserMessage(confirmed.draft.id, confirmed.draft.text)
          return { accepted: true, draftId: confirmed.draft.id }
        } catch (cause) {
          // A transport/receipt error is ambiguous: native may already have
          // accepted this exact input and can still emit Request inclusion
          // proof. Never put it back into a removable draft on ambiguity.
          // Only an authoritative native rejection releases the draft.
          if (object(cause) && cause.source === "sessions_v2"
            && cause.operation === "enqueue_user_message"
            && (cause.type === "validation_error" || cause.type === "state_error"
              || cause.type === "capacity_error"))
            interventionQueue.confirmFailed(request.conversationId, confirmed.draft.id, control.sendId)
          throw cause
        }
      }
      if (request.method === "workspace_access_pending")
        return [...workspaceApprovals.values()].map(item => item.approval)
      if (request.method === "extension_deploy_pending")
        return [...extensionApprovals.values()].map(item => item.approval)
      if (request.method === "extension_deploy_decision") {
        const pending = extensionApprovals.get(request.requestId)
        if (!pending || pending.approval.conversationId !== request.conversationId)
          throw error("extension_deploy_decision", "Extension deploy approval is no longer pending")
        const control = controls.get(request.conversationId)
        if (!control || control.requested || control.sendId !== pending.approval.sendId)
          throw error("extension_deploy_decision", "Owner Send is no longer accepting approvals")
        finishExtensionApproval(request.requestId, request.allow)
        return { accepted: true, requestId: request.requestId }
      }
      if (request.method === "workspace_access_decision") {
        const pending = workspaceApprovals.get(request.requestId)
        if (!pending || pending.approval.conversationId !== request.conversationId)
          throw error("workspace_access_decision", "Workspace approval is no longer pending")
        const control = controls.get(request.conversationId)
        if (!control || control.requested || control.sendId !== pending.approval.sendId)
          throw error("workspace_access_decision", "Owner Send is no longer accepting approvals")
        finishWorkspaceApproval(request.requestId, request.allow)
        return { accepted: true, requestId: request.requestId }
      }
      if (request.method === "rename_conversation") {
        const owner = ownerFor(request.conversationId)
        const title = await renameConversation(owner, request.title, config.nativeExecutable)
        owner.title = title
        emit({ type: "catalog", conversations: catalog() })
        return { renamedId: owner.id, title, conversations: catalog() }
      }
      if (request.method === "delete_conversation") {
        const owner = ownerFor(request.conversationId)
        if (deleting.has(owner.id) || active.has(owner.id) || requestCounts.has(owner.id))
          throw error("delete_conversation", "Hội thoại đang được sử dụng. Hãy dừng phiên và thử lại.", [{ conversationId: owner.id }])
        deleting.add(owner.id)
        try {
          await modelWrites.get(owner.id)
          await accessWrites.get(owner.id)
          await displaySyncs.get(owner.id)
          await dispatcher.flush(owner.id)
          const hasTerminals = [...sends].some(([runId, send]) => send.activity.conversationId === owner.id
            && dispatcher.nativeCommands(owner.id, runId).length > 0)
          if (hasTerminals) {
            const network = selectedNetworks.get(owner.id)
            if (network === undefined) throw error("delete_conversation", "Owned terminal has no network policy")
            const stopped = await terminalCommand(owner, config.nativeExecutable, config.runtimePath, network,
              { operation: "terminal_shutdown" }, terminal && { endpoint: terminal.endpoint, address: terminal.address })
            if (!object(stopped) || stopped.stopped !== true)
              throw error("delete_conversation", "Terminal runtime did not confirm cleanup")
            if (terminal) await dispatcher.dispatchTerminal(owner.id, terminal.inbox)
          }
          const runtimeId = runtimes.get(owner.id)
          if (runtimeId !== undefined) {
            await invoke(sessionPlugin, "close_runtime", { runtime_id: runtimeId })
            runtimes.delete(owner.id)
          }
          await dispatcher.flush(owner.id)
          await removeConversation(config.databaseRoot, owner, config.nativeExecutable)
          owners.delete(owner.id)
          runtimeStates.delete(owner.id)
          interventionQueue.clear(owner.id)
          await sessionRows.forget(owner.id)
          knownRowIds.delete(owner.id)
          selectedNetworks.delete(owner.id)
          statuses.delete(owner.id); usages.delete(owner.id)
          for (const [id, send] of sends) if (send.activity.conversationId === owner.id) sends.delete(id)
          if (view?.owner === owner.id) view = null
          if (selectedId === owner.id) selectedId = owners.keys().next().value ?? ""
          emit({ type: "catalog", conversations: catalog() })
          return { deletedId: owner.id, conversations: catalog(), selectedId: selectedId || null }
        } finally { deleting.delete(owner.id) }
      }
      if (request.method === "panel_context") {
        const owner = ownerFor(request.conversationId)
        if (view?.owner !== owner.id) throw error("panel_context", "Panel conversation is not active")
        return { repositoryPath: owner.repositoryPath }
      }
      if (request.method === "models_reserve" || request.method === "models_register" || request.method === "models_unregister"
        || request.method === "models_refresh") {
        if (!config.modelRegistrationGrant || request.hostAuthorization !== config.modelRegistrationGrant)
          throw error("model_permission", "Model registration requires a Host-owned capability")
      }
      if (request.method === "models_reserve") return modelConfig(async () => {
        extensionModels.reserve(request.namespaces)
        await reloadModels()
        return { reserved: request.namespaces.length }
      })
      if (request.method === "models_register") return modelConfig(async () => {
        const result = extensionModels.register(request.extensionId, request.models, request.prefixes)
        await reloadModels()
        return result
      })
      if (request.method === "models_unregister") return modelConfig(async () => {
        if (active.size) throw error("models_unregister", "Cannot unregister models while a Session is active")
        const removed = extensionModels.unregister(request.extensionId)
        for (const [id, selection] of volatileSelections)
          if (extensionModels.owns(selection.model_id)) volatileSelections.delete(id)
        await reloadModels()
        return { removed }
      })
      if (request.method === "models_refresh") return modelConfig(() => reloadModels(true))
      if (request.method === "mcp_list" || request.method === "mcp_create" || request.method === "mcp_connect") {
        if (!mcp) throw error("mcp", "MCP service is unavailable")
        if (request.method === "mcp_list") return mcp.list()
        if (request.method === "mcp_create") return mcp.create(request.server)
        return mcp.connect(request.mcpId, request.connected)
      }
      if (request.method === "bootstrap") return { conversations: catalog(),
        ...(request.knownModelCatalogToken === modelCatalogToken ? {} : { models }),
        modelCatalogToken, modelCatalogRevision: modelRevision, accessOptions: choices,
        selectedId, activeModelId: activeRaw.model_id, activeSends: [...sends.values()].map(send => send.activity)
          .filter(event => event.status === "running"),
        pendingWorkspaceAccess: [...workspaceApprovals.values()].map(item => item.approval),
        pendingExtensionDeploy: [...extensionApprovals.values()].map(item => item.approval),
        persistenceIssues: [...deliveryIssues].map(([conversationId, issue]) => ({ conversationId, issue })) } satisfies BootstrapWire
      if (request.method === "open") {
        const owner = ownerFor(request.conversationId)
        const selection = await openModel(owner)
        const next: View = { owner: owner.id, id: request.viewId,
          paging: createIndexedHistoryPaging((direction, anchorId) => readDisplayPage(owner, direction, anchorId),
            () => rememberedRows(owner.id), () => sessionRows.isActive(owner.id)),
          loading: true, pending: [] }
        view = next; selectedId = owner.id
        try {
          const change = await next.paging.open()
          if (view === next) emit({ type: "render", conversationId: owner.id, viewId: next.id, change })
        } finally {
          next.loading = false
          if (view === next) for (const update of next.pending) render(owner.id, update.row, update.initial)
          next.pending.length = 0
        }
        return selection
      }
      if (request.method === "resync") {
        const target = view
        // Older focus requests must never change the current conversation or
        // reset its paging cursor. The UI discards an obsolete response too.
        if (!target || target.owner !== request.conversationId || target.id !== request.viewId
          || target.loading) return null
        const owner = ownerFor(target.owner)
        const synced = await target.paging.sync()
        if (view !== target || target.loading) return null
        return { conversationId: owner.id, viewId: target.id, ...synced,
          // Keep catch-up bounded even in a long-lived Desktop process.
          activities: [...sends.values()].filter(item => item.activity.conversationId === owner.id)
            .slice(-64).map(item => item.activity),
          status: effectiveStatus(owner.id), conversations: catalog(),
          persistenceIssue: deliveryIssues.get(owner.id) ?? null,
          ...(usages.has(owner.id) ? { usage: usages.get(owner.id)! } : {}),
        }
      }
      if (request.method === "set_model") {
        await saveModel(ownerFor(request.conversationId), request.selection)
        return true
      }
      if (request.method === "get_access") {
        const owner = ownerFor(request.conversationId)
        await accessWrites.get(owner.id)
        return (await readAccess(owner.repositoryFile, owner.repositoryPath, choices)).id
      }
      if (request.method === "get_filesystem_mode") {
        const owner = ownerFor(request.conversationId)
        await accessWrites.get(owner.id)
        return readFilesystemMode(owner.repositoryFile, owner.repositoryPath)
      }
      if (request.method === "get_host_loopback") {
        const owner = ownerFor(request.conversationId)
        await accessWrites.get(owner.id)
        return readHostLoopback(owner.repositoryFile, owner.repositoryPath)
      }
      if (request.method === "set_host_loopback") {
        const owner = ownerFor(request.conversationId)
        await sendTasks.get(owner.id)?.catch(() => undefined)
        await persistHostLoopback(owner, request.enabled)
        return true
      }
      if (request.method === "set_filesystem_mode") {
        const owner = ownerFor(request.conversationId)
        await sendTasks.get(owner.id)?.catch(() => undefined)
        await persistFilesystemMode(owner, request.mode)
        return true
      }
      if (request.method === "set_access") {
        const owner = ownerFor(request.conversationId)
        const choice = choices.find(option => option.id === request.access)
        if (!choice) throw error("set_access", "Unknown access selection", [{ access: request.access }])
        // Native Session owns the repo.json lock while its request/tool loop
        // runs. A subsequent menu selection is applied after the owner exits,
        // never written through the native lock held by Session.
        await sendTasks.get(owner.id)?.catch(() => undefined)
        await persistAccess(owner, choice)
        return true
      }
      if (request.method === "cancel") return requestCancel(request.conversationId)
      if (request.method === "create") {
        const owner = await createConversation(config.databaseRoot, request.repositoryPath)
        owners.set(owner.id, owner)
        emit({ type: "catalog", conversations: catalog() })
        return { id: owner.id, repositoryPath: owner.repositoryPath }
      }
      if (request.method === "page") {
        const target = view
        if (!target || target.owner !== request.conversationId || target.id !== request.viewId) return false
        // Only the next requested page is executed. Repeated/other-direction
        // requests while it is loading are dropped, never queued for later.
        if (target.loading) return false
        target.loading = true
        try {
          const change = await target.paging.page(request.page)
          if (view === target) emit({ type: "render", conversationId: target.owner, viewId: target.id, change })
          return true
        } finally {
          target.loading = false
          if (view === target) for (const update of target.pending) render(target.owner, update.row, update.initial)
          target.pending.length = 0
        }
      }
      if (request.method !== "send") throw error("request", "Unsupported Desktop request")
      const input = request.input, owner = ownerFor(input.conversationId ?? "")
      const fingerprint = JSON.stringify([owner.id, input.text, input.items, input.images])
      const previous = sends.get(input.id)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw error("send", "Send ID was reused with another payload")
        return { accepted: true, sendId: input.id }
      }
      if (active.has(owner.id)) throw error("send", "Conversation already has an active Send")
      if (input.images?.length) {
        try {
          await checkSendImages(owner.directory, input.images)
          const selected = models.find(model => model.model_id === input.items.model_id)
          if (!selected?.multimodal?.includes("image"))
            throw Error("Mô hình đang chọn không hỗ trợ ảnh. Hãy chọn mô hình có khả năng xem ảnh.")
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Ảnh không hợp lệ hoặc vượt giới hạn."
          emit({ type: "image_send_rejected", conversationId: owner.id, sendId: input.id, message })
          return { accepted: false, sendId: input.id, message }
        }
      }
      sends.set(input.id, { fingerprint, activity: { conversationId: owner.id, sendId: input.id,
        status: "running", startedAtMs: Date.now(), prompt: input.text } })
      active.set(owner.id, input.id)
      try { await sessionRows.begin(owner.id, input.id) }
      catch (cause) { active.delete(owner.id); sends.delete(input.id); throw cause }
      let resolveReady!: () => void
      const ready = new Promise<void>(resolve => { resolveReady = resolve })
      controls.set(owner.id, { sendId: input.id, requested: false, ready, resolveReady })
      activity(owner.id, input.id, "running")
      publishStatus(owner.id, "Đang gọi mô hình")
      const handoff = async () => {
        // Only the native Send's terminal outcome (success or failure) may
        // transfer ownership. DB ACKs and renderer focus never call this.
        for (const row of await sessionRows.handoff(owner.id, input.id))
          publishCommitted(owner.id, row)
      }
      const task = runSend(owner, input).then(async () => {
        await handoff(); activity(owner.id, input.id, "completed")
      }, async cause => {
        report(cause, owner.id)
        // Session API already attempts native close_runtime on error. If the
        // Host still owns its runtime ID, native exit was NOT confirmed: keep
        // Session RAM mounted instead of turning a transport exception into a
        // fictitious native completion.
        if (runtimes.has(owner.id)) {
          publishStatus(owner.id, "Phiên gặp lỗi; chưa xác nhận native đã kết thúc")
          return
        }
        await handoff(); activity(owner.id, input.id, "failed")
      }).finally(() => {
        controls.get(owner.id)?.resolveReady()
        if (!sessionRows.isActive(owner.id)) {
          rejectWorkspaceApprovals(owner.id, input.id)
          rejectExtensionApprovals(owner.id, input.id)
          if (controls.get(owner.id)?.sendId === input.id) controls.delete(owner.id)
          interventionQueue.clear(owner.id)
          for (const id of cancelRows.keys()) if (id.startsWith(`cancel:${owner.id}:${input.id}:`)) cancelRows.delete(id)
          active.delete(owner.id)
          publishStatus(owner.id, "")
        }
        tasks.delete(task)
      })
      sendTasks.set(owner.id, task)
      void task.finally(() => {
        if (sendTasks.get(owner.id) === task) sendTasks.delete(owner.id)
      }).catch(() => undefined)
      tasks.add(task)
      return { accepted: true, sendId: input.id }
  }
  return {
    uploadImage(conversationId: string, source: AsyncIterable<Uint8Array>) {
      if (closing || deleting.has(conversationId)) throw error("image_upload", "Hội thoại không còn khả dụng.")
      return uploadImage(ownerFor(conversationId).directory, source)
    },
    async readImage(conversationId: string, id: string) {
      const owner = ownerFor(conversationId)
      if (!/^[0-9a-f]{64}$/.test(id)) throw error("image", "ID ảnh không hợp lệ.")
      const entries = await import("node:fs/promises").then(fs => fs.readdir(`${owner.directory}/assets`))
      const matched = entries.find(file => file.startsWith(id + "."))
      if (!matched) throw error("image", "Không tìm thấy ảnh.")
      const mime = matched.endsWith(".png") ? "image/png"
        : matched.endsWith(".jpg") ? "image/jpeg" : matched.endsWith(".webp") ? "image/webp" : "image/gif"
      const info = await (await import("node:fs/promises")).stat(`${owner.directory}/assets/${matched}`)
      const bytes = await readImageAsset(owner.directory, { id, mime, size: info.size })
      return { bytes, mime }
    },
    request(request: DesktopRequest): Promise<unknown> {
      const id = request.method === "send" || request.method === "queue_draft" ? request.input.conversationId
        : "conversationId" in request ? request.conversationId : undefined
      if (id && deleting.has(id)) return Promise.reject(error("request", "Hội thoại đang được xóa.", [{ conversationId: id }]))
      const tracked = id && request.method !== "delete_conversation" ? id : undefined
      if (tracked) requestCounts.set(tracked, (requestCounts.get(tracked) ?? 0) + 1)
      const task = handleRequest(request).finally(() => {
        pendingRequests.delete(task)
        if (tracked) {
          const count = (requestCounts.get(tracked) ?? 1) - 1
          if (count) requestCounts.set(tracked, count)
          else requestCounts.delete(tracked)
        }
      })
      pendingRequests.add(task)
      return task
    },
    async close() {
      closing = true
      rejectWorkspaceApprovals()
      rejectExtensionApprovals()
      for (const timer of deliveryTimers.values()) clearTimeout(timer)
      deliveryTimers.clear()
      await Promise.allSettled(pendingRequests)
      const failures: HHError[] = []
      // Cancel native work before waiting; Session retains ownership of its
      // command allocator, runtime reader, DB flush and repository lease.
      for (const owner of controls.keys()) {
        try { requestCancel(owner) }
        catch (cause) { failures.push(normalize_error(cause, { source: "desktop", operation: "shutdown_cancel" })) }
      }
      await Promise.allSettled(tasks)
      for (const owner of controls.keys()) interventionQueue.clear(owner)
      const writes = await Promise.allSettled(modelWrites.values())
      for (const write of writes) if (write.status === "rejected")
        failures.push(normalize_error(write.reason, { source: "desktop", operation: "model_active" }))
      const permissions = await Promise.allSettled(accessWrites.values())
      for (const write of permissions) if (write.status === "rejected")
        failures.push(normalize_error(write.reason, { source: "desktop", operation: "access" }))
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
      try { await sessionRows.dispose() }
      catch (cause) { failures.push(report(cause)) }
      for (const runtimeId of runtimes.values()) {
        try { await invoke(sessionPlugin, "close_runtime", { runtime_id: runtimeId }) }
        catch (cause) { failures.push(report(cause)) }
      }
      runtimeStates.clear()
      if (failures.length) throw { ...error("close", "Desktop resources did not close cleanly"), causes: failures }
    },
  }
}
