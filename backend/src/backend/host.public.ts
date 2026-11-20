import { queryVendorConversations } from "@hh/conversation-list/vendor"
import { listConversations as listCatalogConversations } from "@hh/conversation-list"
import { createManagedConversationOwner } from "./manager_conversation.shared_leaf.js"
import { invoke, resolvePlugin } from "./capability.js"
import { createHostHistory } from "./host.history.support_public.js"
import { createHostSend } from "./host.send.support_public.js"
import { createImageGenerationHandle, createRetryHandle } from "@hh/chat-presentation-core"
import { createTextTranscript } from "@hh/conversation-timeline/transcript"
import { createTimelineWindow } from "@hh/conversation-timeline/viewport"
import { loadLatestPage, loadPage } from "@hh/conversation-history-pager"
import { createTokenDeltaParser } from "@hh/parse-token"
import { normalizeRuntimeEvent, projectHistoryFromCanonicalEvents } from "@hh/conversation-store"
import { attachMcpReferences } from "@hh/chat-client/send"
import { createSendRequestOwner } from "./send_request_owner.js"
import { runOwnedSend } from "./send_lifecycle_owner.js"
import type { ActiveControl, WorkspaceApproval, ExtensionApproval } from "./host.types.js"
import { readFile, readdir, realpath, stat } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { HubChannel } from "@hh/message-hub/channel"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import type { ActiveModelSelection, ChatRenderItem, ConversationActivityEvent, FileChangesRow, FilesystemMode,
  WorkspaceAccessApproval, ExtensionDeployApproval, TerminalUnsandboxedApproval } from "@hh/desktop-protocol/types"
import { createSessionApi, type PluginHandle, type PluginRegistry,
  type SessionEvent } from "@hh/desktop-session"
import { createFileChangeLedger, planInverseEdits, applyUndoResult } from "@hh/file-change-ledger"
import { createToolEventDispatcher, durableSessionEvent, toolRowId,
  type TerminalInbox, type ToolRow } from "@hh/desktop-event-dispatcher"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { error, filesystemModes, isConfirmDraftRequestId, isRenderItem, isTextAppearance, object, type BootstrapWire, type DesktopRequest, type HostEvent } from "@hh/desktop-protocol"
import { accessOptions } from "./config.js";
import type { DesktopConfig } from "./config.contract.js";
import { createCatalog, type ConversationOwner, type SendPermissionSelection } from "./catalog.js"
import { createReadonlyFolderWatcher } from "./readonly_folder_watch.js"
import type { ReadonlyFolderEvent } from "../readonly_folder_event.js"
import { createIndexedHistoryPaging, MAX_RENDER_ROWS } from "./paging.js"
import { createSessionRowRam } from "./session_row_ram.js"
import { createDisplayProjectionOwner } from "./display_projection.js"
import { terminalCommand } from "./terminal.js"
import { createUiState } from "./ui_state.js"
import { createCustomFontsOwner } from "./custom_fonts.js"
import { imageUploadPolicy, readImageAsset, checkSendImages } from "./image_assets.js"
import { assetPath, storeAttachmentBytes } from "./attachment_store.js"
import { createGeneratedImageProjector } from "./generated_image_output.js"
import { createInterventionQueue } from "./intervention_queue.js"
import { agentMessageText } from "./agent_message.js"
import { textRowId } from "./transcript_identity.shared_leaf.js"
import { createFirstAiRowClock } from "./first_ai_row.shared_leaf.js"
import { createFileUndoOwner } from "./file_undo.shared_leaf.js"
import { TerminalReplyAssembler } from "./terminal_reply_frames.js"
import type { McpManager } from "@hh/mcp-workspace"
import { createHostModels } from "./host.models.support_public.js"

export { invoke, resolvePlugin } from "./capability.js";
/** Host Public composes the exact same repository owner as the exported
 * manager-conversation Public API, preserving validation and rollback. */
const { addRepo } = createManagedConversationOwner(normalize_error)
/** Host Public and the stable File Undo API compose one identical native
 * manifest/rollback implementation from canonical SDK/error capabilities. */
const { createFileChangeRecorder, undoFileChanges, confirmFileUndo } = createFileUndoOwner({
  createFileChangeLedger, planInverseEdits, applyUndoResult, is_hh_error, normalize_error,
})
const displayProjection = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
/** Chat Workspace package composition. Session owns request/tool orchestration.
 * emit() is a direct callback into the package-owned Renderer transport, never a Hub outbox.
 */
/** Chat Workspace package composition. Session owns request/tool orchestration.
 * emit() is a direct callback into the package-owned Renderer transport, never a Hub outbox.
 */
export async function createDesktopHost(config: DesktopConfig, registry: PluginRegistry,
  emit: (event: HostEvent) => void, terminal?: { inbox: TerminalInbox; endpoint: string; address: string },
  mcp?: McpManager, onReadonlyFolderEvent?: (event: ReadonlyFolderEvent) => void) {
  const { readCatalog, createConversation, renameConversation, removeConversation,
    readAccess, saveAccess, readFilesystemMode, saveFilesystemMode, readHostLoopback,
    saveHostLoopback, saveReadOnlyFolders, inspectReadOnlyFolders, pruneReadOnlyFolders,
    saveSendPermissions, acquireAccess } = createCatalog({ error, object, filesystemModes,
      normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })
  // Public capability handles are the only production and fixture dependency path.
  const database = await resolvePlugin<PluginHandle>(registry, "database.events")
  const modelPlugin = await resolvePlugin<PluginHandle>(registry, "session.model")
  const sessionPlugin = await resolvePlugin<PluginHandle>(registry, "session.runtime")
  const choices = await accessOptions(config.runtimePath, { error, object })
  const toolDocument: unknown = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const projectGeneratedImages = createGeneratedImageProjector(toolDocument)
  // Public resource owner composes the image MIME policy with the one durable
  // byte writer and native content-addressed path validator.
  const uploadImage = (directory: string, source: AsyncIterable<Uint8Array>) =>
    storeAttachmentBytes(directory, source, imageUploadPolicy, normalize_error)
  const checkImages = (directory: string, images: Parameters<typeof checkSendImages>[1]) =>
    checkSendImages(directory, images, assetPath)
  const payloadTypes = displayProjection.displayPayloadTypes(toolDocument)
  const tokenDocument: unknown = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))
  const protocols: unknown = JSON.parse(await readFile(config.protocolPath, "utf8"))
  const uiState = await createUiState(config.databaseRoot, isTextAppearance)
  const customFonts = createCustomFontsOwner(config.databaseRoot, uiState, normalize_error,
    { assetPath, storeAttachmentBytes })
  const modelState = await createHostModels(config, modelPlugin, protocols, emit,
    { error, object, normalizeError: normalize_error })
  const { extensionModels, modelConfig, reloadModels, modelWrites,
    saveModel, openModel, cachedModelPlugin } = modelState
  const owners = new Map((await readCatalog(config.databaseRoot, listCatalogConversations)).map(owner => [owner.id, owner]))
  let selectedId = config.conversationId
  if (selectedId === "auto") {
    // Opening the Desktop without --conversation resumes the last opened owner.
    // The saved ID is only a preference; a deleted owner falls back to the catalog.
    // Never create a fresh conversation just because the app was launched:
    // unrelated, incomplete directories must not prevent opening the UI.
    const samePath = (left: string, right: string) => process.platform === "win32"
      ? left.toLowerCase() === right.toLowerCase() : left === right
    const existing = owners.get(uiState.conversation() ?? "")
      ?? [...owners.values()].find(owner => samePath(owner.repositoryPath, config.workspace))
      ?? owners.values().next().value
    selectedId = existing?.id ?? "new"
  }
  if (selectedId === "new" || !owners.has(selectedId)) {
    const created = await createConversation(addRepo, config.databaseRoot, config.workspace, selectedId)
    owners.set(created.id, created); selectedId = created.id
  }
  const active = new Map<string, string>()
  const controls = new Map<string, ActiveControl>()
  // These are actual unsent Composer choices, supplied by its owning view.
  // Never infer an agent target's selections from persisted model_active.json.
  const composerSnapshots = new Map<string, { viewId: string; items: Record<string, unknown> }>()
  const agentNextSends = new Set<string>()
  const interventionQueue = createInterventionQueue((conversationId, drafts) =>
    emit({ type: "draft_queue", conversationId, drafts }))
  let interventionEventSequence = 0n
  const nextInterventionEventSequence = () => {
    const now = BigInt(Date.now())
    interventionEventSequence = now > interventionEventSequence ? now : interventionEventSequence + 1n
    return interventionEventSequence
  }
  const workspaceApprovals = new Map<string, WorkspaceApproval<WorkspaceAccessApproval>>()
  const extensionApprovals = new Map<string, ExtensionApproval<ExtensionDeployApproval>>()
  const terminalApprovals = new Map<string, ExtensionApproval<TerminalUnsandboxedApproval>>()
  const finishTerminalApproval = (requestId: string, allow: boolean) => {
    const pending = terminalApprovals.get(requestId)
    if (!pending) return false
    terminalApprovals.delete(requestId)
    pending.signal.removeEventListener("abort", pending.abort)
    pending.resolve(allow)
    emit({ type: "terminal_unsandboxed_resolved", conversationId: pending.approval.conversationId, requestId })
    return true
  }
  const rejectTerminalApprovals = (conversationId?: string, sendId?: string) => {
    for (const [id, pending] of terminalApprovals) {
      if (conversationId !== undefined && pending.approval.conversationId !== conversationId) continue
      if (sendId !== undefined && pending.approval.sendId !== sendId) continue
      finishTerminalApproval(id, false)
    }
  }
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
        return undefined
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
  const usages = new Map<string, { used: number; limit: number }>()
  const deliveryIssues = new Map<string, { pending: number; failure: HHError }>()
  // SSE can reconnect after an error event was emitted. Keep a bounded,
  // owner-scoped RAM receipt so resync can deliver an otherwise lost banner.
  const errorNotices = new Map<string, { id: string; error: HHError }[]>()
  const deliveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const deliveryAttempts = new Map<string, number>()
  let scheduleCompaction: (owner: string) => void = () => {}
  // Four real backend worker threads, one chronological buffer per conversation.
  // Session active/DB are data sources, not competing row-order authorities.
  // Native completion clears Session ownership in place, without moving rows.
  const sessionRows = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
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
  const accessWrites = new Map<string, Promise<void>>()
  const sendTasks = new Map<string, Promise<void>>()
  const undoTasks = new Map<string, Promise<void>>()
  const deleting = new Set<string>()
  const requestCounts = new Map<string, number>()
  const pendingRequests = new Set<Promise<unknown>>()
  let closing = false
  type View = { owner: string; id: string; paging: ReturnType<typeof createIndexedHistoryPaging>;
    loading: boolean; pending: { row: ChatRenderItem; initial: boolean }[];
    opening?: Promise<ActiveModelSelection>; opened?: boolean }
  const views = new Map<string, View>()
  let primaryViewId: string | undefined
  const displayed = (owner: string) => [...views.values()].some(candidate => candidate.owner === owner)
  const ownerFor = (id: string) => {
    const owner = owners.get(id)
    if (!owner) throw error("conversation", "Unknown conversation owner", [{ conversationId: id }])
    return owner
  }
  const locationFor = (id: string) => {
    const owner = ownerFor(id)
    return { directory: owner.directory, file: owner.databaseFile }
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
  const persistReadOnlyFolders = async (owner: ConversationOwner, paths: readonly string[]): Promise<string[]> => {
    const previous = accessWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).then(() =>
      saveReadOnlyFolders(owner.repositoryFile, owner.repositoryPath, paths, config.nativeExecutable))
    const tracked = pending.then(() => undefined)
    accessWrites.set(owner.id, tracked)
    try { return await pending }
    finally { if (accessWrites.get(owner.id) === tracked) accessWrites.delete(owner.id) }
  }
  const persistSendPermissions = async (owner: ConversationOwner, selection: SendPermissionSelection) => {
    const previous = accessWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).then(() =>
      saveSendPermissions(owner.repositoryFile, owner.repositoryPath, selection, config.nativeExecutable))
    const tracked = pending.then(() => undefined)
    accessWrites.set(owner.id, tracked)
    void tracked.catch(() => {}) // The caller still receives the original failure through pending.
    try { return await pending }
    finally { if (accessWrites.get(owner.id) === tracked) accessWrites.delete(owner.id) }
  }
  const watcherChanged = (conversationId: string, directories: (string | null)[]) => {
    if (closing || deleting.has(conversationId) || !owners.has(conversationId)) return
    onReadonlyFolderEvent?.({ type: "readonly_folder_changed", conversationId, directories })
    // The notification consumer may start deleting this conversation synchronously.
    // Never schedule a stale repo.json read after that ownership transition.
    if (closing || deleting.has(conversationId) || !owners.has(conversationId)) return
    const owner = owners.get(conversationId)!
    void reconcileReadOnlyFolders(owner).catch(cause => report(cause, conversationId))
  }
  const watchers = new Map<string, ReturnType<typeof createReadonlyFolderWatcher>>()
  const trackFolders = (id: string, root: string, paths: readonly string[]) => {
    if (closing || deleting.has(id) || !displayed(id)) return
    let watcher = watchers.get(id)
    if (!watcher) { watcher = createReadonlyFolderWatcher(watcherChanged); watchers.set(id, watcher) }
    watcher.track(id, root, paths)
  }
  const releaseView = (id: string) => {
    const target = views.get(id)
    if (!target) return false
    views.delete(id)
    target.pending.length = 0
    if (primaryViewId === id) primaryViewId = undefined
    if (!displayed(target.owner)) { watchers.get(target.owner)?.close(); watchers.delete(target.owner) }
    // A closed sidebar no longer pins its 120-row range in the single owner
    // timeline; the next durable cleanup can release those DB-backed rows.
    scheduleCompaction(target.owner)
    return true
  }
  const readonlyPrunes = new Map<string, Promise<string[]>>()
  // Watcher checks are not Desktop requests, so requestCounts cannot fence them.
  // Track their whole lifetime, including the read before a possible native lock.
  const readonlyChecks = new Map<string, Set<Promise<string[]>>>()
  const reconcileReadOnlyFolders = (owner: ConversationOwner): Promise<string[]> => {
    if (closing || deleting.has(owner.id) || owners.get(owner.id) !== owner)
      return Promise.resolve([])
    const task = (async (): Promise<string[]> => {
      await accessWrites.get(owner.id)
      if (closing || deleting.has(owner.id)) return []
      const preview = await inspectReadOnlyFolders(owner.repositoryFile, owner.repositoryPath, config.nativeExecutable)
      if (closing || deleting.has(owner.id)) return []
      if (!preview.changed) {
        if (displayed(owner.id)) trackFolders(owner.id, owner.repositoryPath, preview.paths)
        return preview.paths
      }
      const existing = readonlyPrunes.get(owner.id)
      if (existing) return existing
      const prune = (async () => {
        // Native Session may hold the repo.json lease. A deletion may start
        // while these awaits are pending: recheck before acquiring a new lock.
        await sendTasks.get(owner.id)?.catch(() => undefined)
        if (closing || deleting.has(owner.id)) return []
        const previous = accessWrites.get(owner.id)
        const pending = (previous ?? Promise.resolve()).then(() =>
          pruneReadOnlyFolders(owner.repositoryFile, owner.repositoryPath, config.nativeExecutable))
        const tracked = pending.then(() => undefined)
        accessWrites.set(owner.id, tracked)
        try {
          const result = await pending
          if (closing || deleting.has(owner.id) || !owners.has(owner.id)) return result.paths
          if (displayed(owner.id)) trackFolders(owner.id, owner.repositoryPath, result.paths)
          if (result.changed) onReadonlyFolderEvent?.({
            type: "readonly_folder_selection", conversationId: owner.id, paths: result.paths,
          })
          return result.paths
        } finally {
          if (accessWrites.get(owner.id) === tracked) accessWrites.delete(owner.id)
        }
      })()
      readonlyPrunes.set(owner.id, prune)
      try { return await prune }
      finally { if (readonlyPrunes.get(owner.id) === prune) readonlyPrunes.delete(owner.id) }
    })()
    let checks = readonlyChecks.get(owner.id)
    if (!checks) { checks = new Set(); readonlyChecks.set(owner.id, checks) }
    checks.add(task)
    void task.finally(() => {
      checks.delete(task)
      if (!checks.size && readonlyChecks.get(owner.id) === checks) readonlyChecks.delete(owner.id)
    }).catch(() => undefined)
    return task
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
    const noticeId = conversationId === undefined ? undefined : randomUUID()
    if (conversationId !== undefined && noticeId !== undefined) {
      const previous = errorNotices.get(conversationId) ?? []
      errorNotices.set(conversationId, [...previous, { id: noticeId, error: failure }].slice(-8))
    }
    emit({ type: "error", conversationId, ...(noticeId ? { noticeId } : {}), error: failure }); return failure
  }
  const publishView = (target: View, row: ChatRenderItem, initial = false) => {
    if (target.loading) { target.pending.push({ row, initial }); return }
    const loaded = target.paging.ids().includes(row.id ?? "")
    if (!loaded && (!initial || !target.paging.atTail())) return
    if (initial) target.paging.live(row)
    emit({ type: "render", conversationId: target.owner, viewId: target.id, change: initial
      ? { type: "append", items: [row] } : { type: "update", id: row.id ?? "", item: row } })
  }
  const publishCommitted = (owner: string, row: ChatRenderItem, initial = false) => {
    for (const target of views.values()) if (target.owner === owner) publishView(target, row, initial)
  }
  const pendingFirstAiEvents = new Map<string, SessionEvent>()
  const firstAiEventKey = (owner: string, sendId: string) => JSON.stringify([owner, sendId])
  const firstAiStarts = new Map<string, number>()
  const firstAiRowClock = createFirstAiRowClock(({ conversationId, sendId, rowId, rowType, timestampMs }) => {
    const event: SessionEvent = {
      kind: "event", sequence: nextInterventionEventSequence(),
      timestamp_ms: timestampMs, source: "chat_workspace", level: 2,
      type: "first_ai_row_started",
      references: [{ type: "desktop_run_id", value: sendId }],
      data: { row_id: rowId, row_type: rowType },
    }
    // An onToolReady callback runs *inside* the native queue's push. Defer
    // this one metadata receipt until that event has been appended, so the
    // first-row marker never precedes its causal native tool snapshot in DB.
    pendingFirstAiEvents.set(firstAiEventKey(conversationId, sendId), event)
    firstAiStarts.set(firstAiEventKey(conversationId, sendId), timestampMs)
  })
  const markFirstAiRow = (owner: string, sendId: string, rowId: string,
    rowType: "reply" | "thinking" | "tool" | "generated_image", timestampMs: number) => {
    if (active.get(owner) !== sendId) return false
    return firstAiRowClock.mark({ conversationId: owner, sendId, rowId, rowType, timestampMs })
  }
  const flushFirstAiRow = (owner: string, sendId: string) => {
    const key = firstAiEventKey(owner, sendId)
    const event = pendingFirstAiEvents.get(key)
    if (!event) return
    // The same durable Session queue stores this one small receipt; it is
    // not an additional transcript, renderer, or SQLite table.
    dispatcher.sessionBuffer(owner, sendId).push(event)
    pendingFirstAiEvents.delete(key)
  }
  type PendingText = { latest?: { row: ChatRenderItem; initial: boolean }; promise: Promise<void> }
  const pendingText = new Map<string, PendingText>()
  const render = (owner: string, row: ChatRenderItem, initial = false): Promise<void> => {
    const first = !!row.id && !idsFor(owner).has(row.id)
    if (row.id) idsFor(owner).add(row.id)
    const append = initial && first
    // One in-flight RAM worker write per text identity. Streaming events
    // supersede older snapshots rather than queueing thousands of copies of
    // the same increasingly large text row behind the worker.
    if (row.id && (row.type === "reply" || row.type === "thinking" || row.type === "generated_image")) {
      const id = `${owner}\0${row.id}`
      const existing = pendingText.get(id)
      if (existing) {
        existing.latest = { row, initial: append }
        return existing.promise
      }
      const slot: PendingText = { latest: { row, initial: append }, promise: Promise.resolve() }
      pendingText.set(id, slot)
      slot.promise = (async () => {
        while (slot.latest) {
          const next = slot.latest
          slot.latest = undefined
          const current = await sessionRows.remember(owner, next.row)
          publishCommitted(owner, current, next.initial)
        }
      })().finally(() => {
        if (pendingText.get(id) === slot) pendingText.delete(id)
      })
      void slot.promise.catch(cause => report(cause, owner))
      return slot.promise
    }
    // User/proof/tool rows preserve their exact native ordering.
    const committed = sessionRows.remember(owner, row).then(current => publishCommitted(owner, current, append))
    void committed.catch(cause => { report(cause, owner) })
    return committed
  }
  const toolRow = (owner: string, row: ToolRow, initial = false) => {
    if (!isRenderItem(row)) throw error("render", "Tool projection is invalid")
    if (initial && row.type === "tool" && row.id && row.callId && row.sendId
      && row.lifecycle && row.lifecycle.status === "running"
      && row.name !== "retry" && row.name !== "cancel"
      && Number.isSafeInteger(row.lifecycle.startedAtMs))
      markFirstAiRow(owner, row.sendId, row.id, "tool", row.lifecycle.startedAtMs)
    // Host may already have inserted the consent placeholder. Native's later
    // snapshot updates that same identity rather than appending a second row.
    const alreadyRendered = row.name === "RequestWorkspaceAccess"
      && idsFor(owner).has(row.id)
    void render(owner, row, initial && !alreadyRendered)
  }
  let refreshFinalizedOnPersistence: ((owner: string) => void) | undefined
  const dispatcher = createToolEventDispatcher({ document: toolDocument, database,
    protocolRegistryPath: config.protocolPath,
    locateConversation: locationFor,
    ui: {
      // Background Sessions must keep their tool timeline in RAM even when
      // another conversation owns the visible Chat viewport.
      bufferFor: owner => displayed(owner) || sessionRows.isActive(owner) || idsFor(owner).size > 0 ? {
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
        // The whole Session has reached SQLite. Defer its render-RAM release;
        // never drop native rows on a transport ACK or partial DB delivery.
        if (pending === 0) {
          scheduleCompaction(owner)
          // A failed commit may finish on a later journal retry. Only the
          // persisted Send seal authorizes the final duration row.
          refreshFinalizedOnPersistence?.(owner)
        }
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
  const catalog = () => [...owners.values()].map(({ id, repositoryPath, title, chat_vendor }) =>
    ({ id, repositoryPath, title, ...(chat_vendor ? { chat_vendor } : {}) }))
  // Both ordinary UI and authenticated vendors use this one creation branch.
  const createCatalogConversation = async (repositoryPath: string, extensionId?: string) => {
    const owner = await createConversation(addRepo, config.databaseRoot, repositoryPath, "new", extensionId)
    owners.set(owner.id, owner)
    emit({ type: "catalog", conversations: catalog() })
    return owner
  }
  let hasUnsealedDuration: (owner: string) => boolean = () => false
  const { displaySyncs, readDisplayPage, ensureDisplayCache } = createHostHistory({
    database, toolDocument, payloadTypes, locationFor, sessionRows, idsFor, display: displayProjection,
    dbRoot: config.databaseRoot, repoFor: owner => basename(dirname(owner.directory)),
    loadLatestPage, loadPage,
    isSendActive: owner => active.has(owner) || hasUnsealedDuration(owner),
    validation: { error, object, isRenderItem },
  })
  const compactionTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const compactionJobs = new Map<string, Promise<void>>()
  const compactionReschedule = new Set<string>()
  scheduleCompaction = owner => {
    if (closing || !owners.has(owner) || sessionRows.isActive(owner)
      || compactionTimers.has(owner)) return
    if (compactionJobs.has(owner)) { compactionReschedule.add(owner); return }
    const timer = setTimeout(() => {
      compactionTimers.delete(owner)
      const target = owners.get(owner)
      if (closing || !target || sessionRows.isActive(owner) || deleting.has(owner)) return
      const task = (async () => {
        // The index must be durable BEFORE worker RAM is shortened; a failed
        // DB projection retains every row and can retry at the next EOF.
        await ensureDisplayCache(target)
        if (closing || sessionRows.isActive(owner) || owners.get(owner) !== target) return
        // Page/open requests may be hydrating another view of the same owner.
        // They pin their rows only when their page mutation has committed.
        // Skip this cycle; their finally branch schedules another one.
        if ([...views.values()].some(view => view.owner === owner && view.loading)) return
        const visibleIds = [...views.values()].filter(view => view.owner === owner)
          .flatMap(view => view.paging.ids())
        await sessionRows.compact(owner, visibleIds, MAX_RENDER_ROWS)
      })().catch(cause => { report(cause, owner) })
      compactionJobs.set(owner, task)
      void task.finally(() => {
        if (compactionJobs.get(owner) === task) compactionJobs.delete(owner)
        if (compactionReschedule.delete(owner)) scheduleCompaction(owner)
      })
    }, 1500)
    timer.unref?.()
    compactionTimers.set(owner, timer)
  }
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
        if ((name === "close_runtime" || name === "release_persistent_runtime") && reply.error === null)
          for (const [owner, runtimeId] of runtimes) if (runtimeId === input.runtime_id) runtimes.delete(owner)
        return reply
      } } }
    },
  }
  const activity = (conversationId: string, sendId: string, status: ConversationActivityEvent["status"],
    retractUserMessage = false) => {
    const saved = sends.get(sendId)
    const event: ConversationActivityEvent = { conversationId, sendId, status,
      ...(status === "failed" && retractUserMessage ? { retractUserMessage: true } : {}),
      ...(status === "running" && saved?.activity.startedAtMs !== undefined
        ? { startedAtMs: saved.activity.startedAtMs, prompt: saved.activity.prompt } : {}) }
    if (saved) saved.activity = event
    emit({ type: "activity", activity: event })
  }
  const publishPauseState = (conversationId: string, sendId: string,
    state: "pausing" | "paused" | "resuming" | "running") => {
    const control = controls.get(conversationId)
    const saved = sends.get(sendId)
    if (!control || control.sendId !== sendId || !saved || saved.activity.status !== "running") return
    control.pauseState = state === "running" ? undefined : state
    saved.activity = { ...saved.activity, pauseState: control.pauseState }
    emit({ type: "activity", activity: saved.activity })
  }
  const sendFlow = createHostSend({ createSessionApi,
    history: {
      normalize: (event: SessionEvent, protocolPath: string) =>
        normalizeRuntimeEvent({ ...event, references: [...event.references] }, protocolPath),
      project: (events: readonly SessionEvent[],
        fragments: readonly ReturnType<typeof normalizeRuntimeEvent>[], protocolPath: string) =>
        projectHistoryFromCanonicalEvents(
          events.map(event => ({ ...event, references: [...event.references] })),
          fragments, protocolPath),
    },
    createImageGenerationHandle, createRetryHandle, createFileChangeRecorder, uploadImage,
    durableSessionEvent, toolRowId, acquireAccess, display: displayProjection,
    attachMcpReferences,
    createTranscriptPorts: document => ({
      parser: createTokenDeltaParser(document),
      accumulator: createTextTranscript({ rowId: input =>
        textRowId(input.conversationId, input.sendId, input.streamId, input.channel) }),
      error, object,
    }),
    protocol: { error, filesystemModes, object, normalizeError: normalize_error, isError: is_hh_error },
    config, database, sessionPlugin, registryWithOwnership,
    dispatcher, choices, protocols, tokenDocument, extensionModels, projectGeneratedImages,
    interventionQueue, controls, workspaceApprovals, extensionApprovals, terminalApprovals, runtimes,
    selectedNetworks, usages, terminal, mcp, closing: () => closing, emit, locationFor,
    idsFor, saveModel, persistSendPermissions,
    nextInterventionEventSequence, render, markFirstAiRow, flushFirstAiRow,
    firstAiRowAtMs: (owner: string, sendId: string) => firstAiStarts.get(firstAiEventKey(owner, sendId)),
    report,
    finishWorkspaceApproval, finishExtensionApproval, finishTerminalApproval, rejectWorkspaceApprovals,
    rejectExtensionApprovals, rejectTerminalApprovals, catalog, publishPauseState, sendMessage, listConversations,
    maxRequestRetries: () => uiState.preferences().maxRequestRetries ?? 0,
  })
  hasUnsealedDuration = sendFlow.hasPendingDuration
  refreshFinalizedOnPersistence = sendFlow.refreshFinalized
  const sendOwner = createSendRequestOwner({ ownerFor, sends, active, controls,
    undoTasks, sendTasks, tasks, sessionRows, flow: sendFlow,
    isClosing: () => closing,
    validateModel: (owner, input) => { if (owner.chat_vendor) modelState.validateModel(owner, {
      model_id: typeof input.items.model_id === "string" ? input.items.model_id : "",
      ...(typeof input.items.reasoning_effort === "string" ? { reasoning_effort: input.items.reasoning_effort } : {}),
    }) },
    onAdmitted: (owner, sendId) => interventionQueue.bindUnsent(owner, sendId),
    onReleased: (ownerId, sendId) => {
      firstAiRowClock.release(ownerId, sendId)
      pendingFirstAiEvents.delete(firstAiEventKey(ownerId, sendId))
      firstAiStarts.delete(firstAiEventKey(ownerId, sendId))
      if (closing) { interventionQueue.clear(ownerId); return }
      const draft = interventionQueue.prepareNextSend(ownerId, sendId)
      if (!draft) return
      const fromAgent = agentNextSends.delete(`${ownerId}\0${draft.id}`)
      let reservation: ReturnType<typeof sendOwner.reserve>
      try { reservation = sendOwner.reserve(ownerId, draft.id) }
      catch (cause) { interventionQueue.failNextSend(ownerId, draft.id); report(cause, ownerId); return }
      const task = (async () => {
        try {
          const owner = ownerFor(ownerId)
          await accessWrites.get(ownerId)
          const snapshot = fromAgent ? composerSnapshots.get(ownerId)?.items : undefined
          if (fromAgent && !snapshot)
            throw error("SendMessage", "Existing target conversation has no Composer selection snapshot; open it first")
          const model = snapshot ? null : await openModel(owner)
          const access = snapshot ? null
            : await readAccess(owner.repositoryFile, owner.repositoryPath, choices, config.nativeExecutable)
          if (closing) { interventionQueue.clear(ownerId); return }
          // Text only: never replay the previous Send's images/references or
          // stale filesystem/loopback overrides. Missing permission fields are
          // resolved from repo.json by the normal locked Send commit.
          const receipt = await sendOwner.send({ type: "send", id: draft.id,
            conversationId: ownerId, text: draft.text,
            items: snapshot ? { ...snapshot } : { ...model, access: access!.id } }, reservation)
          if (receipt.accepted !== true) throw error("queued_send", "Queued user Send was not admitted")
          interventionQueue.finishNextSend(ownerId, draft.id)
        } catch (cause) {
          // Roll back only an unowned admission. A live/reserved Send must not
          // become an editable draft and get submitted twice.
          sendOwner.releaseReservation(reservation)
          const current = active.get(ownerId)
          if (closing) interventionQueue.clear(ownerId)
          else if (current !== draft.id) {
            interventionQueue.failNextSend(ownerId, draft.id)
            if (current) interventionQueue.bindUnsent(ownerId, current)
          }
          report(cause, ownerId)
        } finally { sendOwner.releaseReservation(reservation) }
      })().finally(() => pendingRequests.delete(task))
      // Drain this metadata/admission work before shutdown snapshots native tasks.
      pendingRequests.add(task)
    },
    models: () => modelState.models, checkImages, runOwnedSend,
    invalidSend: message => error("send", message), runtimes,
    closeRuntime: async (conversationId, runtimeId) => {
      await invoke(sessionPlugin, "close_runtime", { runtime_id: runtimeId })
      if (runtimes.get(conversationId) === runtimeId) runtimes.delete(conversationId)
    },
    normalize: (cause, operation) => normalize_error(cause, { source: "chat_workspace", operation }),
    isError: is_hh_error, emit, activity,
    rejectWorkspaceApprovals, rejectExtensionApprovals, rejectTerminalApprovals, report })
  const requestCancel = (conversationId: string) => {
    ownerFor(conversationId)
    const control = controls.get(conversationId)
    if (!control) throw error("cancel", "No active Session for this conversation", [{ conversationId }])
    if (control.pauseState) throw error("cancel", "Cannot Stop a pausing or paused Session")
    if (!control.requested) {
      control.requested = true
      control.resolveReady()
      rejectWorkspaceApprovals(conversationId, control.sendId)
      rejectExtensionApprovals(conversationId, control.sendId)
      rejectTerminalApprovals(conversationId, control.sendId)
      if (control.phase === "preflight") control.cancelBeforeNative.abort()
      else if (control.cancel) void control.cancel().catch(cause => report(cause, conversationId))
    }
    return { accepted: true, sendId: control.sendId }
  }
  const confirmDraft = async (conversationId: string, draftId: string, requestId?: string) => {
  if (requestId !== undefined && !isConfirmDraftRequestId(requestId))
    throw error("confirm_draft", "Invalid confirmation request ID")
  ownerFor(conversationId)
  const control = controls.get(conversationId)
  if (!control || control.requested || active.get(conversationId) !== control.sendId)
    throw error("confirm_draft", "Conversation has no active native Session")
  const confirmed = interventionQueue.beginConfirm(conversationId, draftId, control.sendId, requestId)
  const receipt = () => ({ accepted: true as const, draftId: confirmed.draft.id,
    ...(requestId === undefined ? {} : { confirmRequestId: requestId }) })
  if (confirmed.alreadySubmitting) return receipt()
  try {
    await control.ready
    if (controls.get(conversationId) !== control || control.requested || !control.enqueueUserMessage)
      throw error("confirm_draft", "Native Session is no longer accepting the draft")
    await control.enqueueUserMessage(confirmed.draft.id, confirmed.draft.text)
    return receipt()
  } catch (cause) {
    // A transport/receipt error is ambiguous: native may already have
    // accepted this exact input and can still emit Request inclusion
    // proof. Never put it back into a removable draft on ambiguity.
    // Only an authoritative native rejection releases the draft.
    if (object(cause) && cause.source === "sessions_v2"
      && cause.operation === "enqueue_user_message"
      && (cause.type === "validation_error" || cause.type === "state_error"
        || cause.type === "capacity_error"))
      interventionQueue.confirmFailed(conversationId, confirmed.draft.id, control.sendId)
    throw cause
  }
  }
  function messageSource(sourceId: string, sourceSendId: string, operation: string) {
    if (closing) throw error(operation, "Chat Workspace is closing")
    const source = ownerFor(sourceId), sender = controls.get(sourceId)
    if (!sender || sender.sendId !== sourceSendId || sender.requested || sender.ended || active.get(sourceId) !== sourceSendId)
      throw error(operation, "Sending Session no longer owns this tool call")
    return source
  }
  async function listConversations(sourceId: string, sourceSendId: string) {
    const source = messageSource(sourceId, sourceSendId, "ListConversations")
    // Scope follows the calling owner, never config.workspace or the selected UI tab.
    // Keep that owner's row in the list and identify it explicitly for the caller.
    return { currentConversationId: source.id, conversations: [...owners.values()]
      .filter(owner => relative(source.repositoryPath, owner.repositoryPath) === "")
      .map(owner => ({ id: owner.id, title: owner.title,
        status: active.has(owner.id) && !controls.get(owner.id)?.ended ? "active" : "idle" })) }
  }
  /** Thin application adapter: existing queue/confirm or existing ordinary Send. */
  async function sendMessage(sourceId: string, sourceSendId: string,
    message: { id: string; conversationId: string; text: string }): Promise<{
      accepted: true; inputId: string; conversationId: string; delivery: "intervention" | "next_send" | "send"
    }> {
    const source = messageSource(sourceId, sourceSendId, "SendMessage")
    if (typeof message.id !== "string" || !message.id || message.id.includes("\0") || Buffer.byteLength(message.id, "utf8") > 256)
      throw error("SendMessage", "Invalid trusted input identity")
    const text = agentMessageText(source.id, message.text, reason => error("SendMessage", reason))
    if (typeof message.conversationId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(message.conversationId))
      throw error("SendMessage", "Target ID must contain 1..100 letters, digits, underscores or hyphens")
    let target = owners.get(message.conversationId)
    const created = !target
    if (!target) {
      // Inherit the calling Send's actual model/reasoning, not a UI selection
      // or a later model_active.json write. Existing targets remain untouched.
      const selection = controls.get(sourceId)?.modelSelection
      if (!selection) throw error("SendMessage", "Sending Session has no model selection")
      target = await createConversation(addRepo, config.databaseRoot, source.repositoryPath, message.conversationId)
      owners.set(target.id, target)
      await saveModel(target, selection)
      emit({ type: "catalog", conversations: catalog() })
    }
    if (relative(source.repositoryPath, target.repositoryPath) !== "")
      throw error("SendMessage", "Target conversation must belong to the same repository")
    if (deleting.has(target.id)) throw error("SendMessage", "Target conversation is being deleted")
    if (closing) throw error("SendMessage", "Chat Workspace is closing")
    const receipt = (delivery: "intervention" | "next_send" | "send") => ({
      accepted: true as const, inputId: message.id, conversationId: target.id, delivery,
    })
    const sendId = active.get(target.id)
    if (sendId) {
      const queuedKey = `${target.id}\0${message.id}`
      // Record origin BEFORE queue admission: EOF may race the asynchronous
      // intervention handshake and start the next ordinary Send immediately.
      agentNextSends.add(queuedKey)
      try { interventionQueue.add({ id: message.id, conversationId: target.id, text }, target.id, sendId) }
      catch (cause) { agentNextSends.delete(queuedKey); throw cause }
      const control = controls.get(target.id)
      // A finishing/starting Send already owns this conversation. Untouched
      // queued text uses the existing EOF -> normal-next-Send behavior.
      if (!control || control.ended || control.requested) return receipt("next_send")
      await control.ready
      if (controls.get(target.id) !== control || control.ended || control.requested || !control.enqueueUserMessage)
        return receipt("next_send")
      await confirmDraft(target.id, message.id)
      agentNextSends.delete(queuedKey)
      return receipt("intervention")
    }
    const reservation = sendOwner.reserve(target.id, message.id)
    try {
      await accessWrites.get(target.id)
      // Newly created targets keep the original sender-model inheritance.
      // Existing targets use the same unsent choices as their Composer Send.
      // Do not read saved model_active.json or silently choose the default.
      const snapshot = created ? undefined : composerSnapshots.get(target.id)?.items
      if (!created && !snapshot)
        throw error("SendMessage", "Existing target conversation has no Composer selection snapshot; open it first")
      const model = created ? await openModel(target) : null
      const access = created
        ? await readAccess(target.repositoryFile, target.repositoryPath, choices, config.nativeExecutable) : null
      if (closing) throw error("SendMessage", "Chat Workspace is closing")
      const accepted = await sendOwner.send({ type: "send", id: message.id,
        conversationId: target.id, text,
        items: snapshot ? { ...snapshot } : { ...model, access: access!.id } }, reservation)
      if (!accepted.accepted) throw error("SendMessage", "Normal user Send was not admitted")
      if (created) composerSnapshots.set(target.id, { viewId: "agent-created",
        items: { ...model, access: access!.id } })
      return receipt("send")
    } finally { sendOwner.releaseReservation(reservation) }
  }
  const handleRequest = async (request: DesktopRequest): Promise<unknown> => {
      if (closing) throw error("request", "Desktop is closing")
      if (request.method === "terminal_finish_early") {
        const owner = ownerFor(request.conversationId)
        const control = controls.get(owner.id)
        // The selected viewport is not an authority. An active Send and the
        // native TerminalRun's exact tool/terminal binding must both agree.
        if (active.get(owner.id) !== request.sendId || !control
          || control.sendId !== request.sendId || control.phase !== "native"
          || control.requested || control.ended
          || !dispatcher.ownsActiveTerminalRun(owner.id, request.sendId, request.toolCallId, request.terminalId))
          throw { source: "chat_workspace", operation: "terminal_finish_early", type: "state_error",
            message: "TerminalRun is no longer active or does not belong to this Send",
            data: [{ conversationId: owner.id, sendId: request.sendId,
              toolCallId: request.toolCallId, terminalId: request.terminalId }], causes: [] } satisfies HHError
        const network = selectedNetworks.get(owner.id)
        if (network === undefined)
          throw error("terminal_finish_early", "Active TerminalRun has no selected network policy")
        return terminalCommand(owner, config.nativeExecutable, config.runtimePath, network,
          { operation: "terminal_command", action: "finish_early", terminalId: request.terminalId,
            ...(request.message === undefined ? {} : { message: request.message }) },
          TerminalReplyAssembler, { error, object, isError: is_hh_error },
          terminal && { endpoint: terminal.endpoint, address: terminal.address }, HubChannel.connect)
      }
      if (request.method === "undo_files") {
        const owner = ownerFor(request.conversationId)
        if (active.has(owner.id) || undoTasks.has(owner.id))
          throw { source: "chat_workspace", operation: "file_undo", type: "state_error",
            message: "Cannot Undo during an active Send or Undo", data: [{ conversationId: owner.id }],
            causes: [] } satisfies HHError
        const runId = `undo-${request.sendId}-${randomUUID()}`
        const task = (async () => {
          const buffer = dispatcher.sessionBuffer(owner.id, runId)
          const update = async (row: FileChangesRow) => {
            const event: SessionEvent = { kind: "event", sequence: nextInterventionEventSequence(),
              timestamp_ms: Date.now(), source: "chat_workspace", level: 2, type: "file_undo_update",
              references: [{ type: "desktop_run_id", value: runId }], data: { row } }
            buffer.push(event)
            await render(owner.id, row)
          }
          await undoFileChanges({
            directory: owner.directory, conversationId: owner.id, sendId: request.sendId,
            repository: owner.repositoryPath, executable: config.nativeExecutable,
            onStart: update,
            onResult: async (row, item) => {
              await update(row)
              emit({ type: "file_undo_result", conversationId: owner.id, sendId: request.sendId, result: item })
            },
            onComplete: update,
          })
          // Native batch results and their latest per-file state must already
          // have a durable receipt before confirmation can be attempted.
          await dispatcher.checkpointSession(owner.id, runId)
          const confirmed = await confirmFileUndo(owner.directory, owner.id, request.sendId, owner.repositoryPath)
          const finishRun = `undo-confirmed-${request.sendId}-${randomUUID()}`
          dispatcher.sessionBuffer(owner.id, finishRun).push({
            kind: "event", sequence: nextInterventionEventSequence(),
            timestamp_ms: Date.now(), source: "chat_workspace", level: 2, type: "file_undo_update",
            references: [{ type: "desktop_run_id", value: finishRun }], data: { row: confirmed },
          } satisfies SessionEvent)
          await dispatcher.checkpointSession(owner.id, finishRun)
          await render(owner.id, confirmed)
          // The one trustworthy unlock signal: all edit results, manifest and
          // both durable event receipts have reached native completion.
          emit({ type: "file_undo_finished", conversationId: owner.id, sendId: request.sendId })
          return { accepted: true, sendId: request.sendId }
        })()
        undoTasks.set(owner.id, task.then(() => undefined, () => undefined))
        try { return await task }
        finally { undoTasks.delete(owner.id) }
      }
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
      if (request.method === "edit_draft") {
        ownerFor(request.conversationId)
        const sendId = active.get(request.conversationId)
        if (!sendId || controls.get(request.conversationId)?.requested)
          throw error("edit_draft", "Draft Session is no longer accepting changes")
        return interventionQueue.edit(request.conversationId, request.draftId, request.text, sendId)
      }
      if (request.method === "confirm_draft")
        return confirmDraft(request.conversationId, request.draftId, request.requestId)
      if (request.method === "workspace_access_pending")
        return [...workspaceApprovals.values()].map(item => item.approval)
      if (request.method === "extension_deploy_pending")
        return [...extensionApprovals.values()].map(item => item.approval)
      if (request.method === "terminal_unsandboxed_pending")
        return [...terminalApprovals.values()].map(item => item.approval)
      if (request.method === "terminal_unsandboxed_decision") {
        const pending = terminalApprovals.get(request.requestId)
        if (!pending || pending.approval.conversationId !== request.conversationId)
          throw error("terminal_unsandboxed_decision", "TerminalRun approval is no longer pending")
        const control = controls.get(request.conversationId)
        if (!control || control.requested || control.sendId !== pending.approval.sendId)
          throw error("terminal_unsandboxed_decision", "Owner Send is no longer accepting approvals")
        finishTerminalApproval(request.requestId, request.allow)
        return { accepted: true, requestId: request.requestId }
      }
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
      if (request.method === "get_conversation_database_path") {
        const owner = ownerFor(request.conversationId)
        return { conversationId: owner.id, databasePath: join(owner.directory, owner.databaseFile) }
      }
      if (request.method === "copy_session_raw" || request.method === "rate_session") {
        const owner = ownerFor(request.conversationId)
        const location = { ...locationFor(owner.id), send_id: request.sendId }
        // Both capabilities require the SQLite seal produced after native
        // release, last terminal receipt and the final Session DB flush.
        if (request.method === "rate_session") {
          const changed = await invoke(database, "set_send_feedback", {
            ...location, feedback: request.rating,
          })
          if (!object(changed) || changed.feedback !== request.rating)
            throw error("rate_session", "Database did not confirm Send feedback")
          // The clicked WorkDurationRow commits its own feedback state after
          // this DB acknowledgement. Publishing another render-buffer row
          // here remounted the entire Chat group and made the OTHER icons
          // flash/reload. History and reopened views read persisted feedback
          // from the database instead, without a redundant transcript diff.
          return { rating: request.rating }
        }
        const cursor = request.cursor
        const parts = cursor?.match(/^([1-9]\d{0,18}):(0|[1-9]\d{0,15})$/)
        if (cursor !== undefined && (!parts || BigInt(parts[1]!) > 9223372036854775807n
          || !Number.isSafeInteger(Number(parts[2]))))
          throw error("copy_session_raw", "Invalid raw-copy cursor")
        const page = await invoke(database, "read_send_raw_page", { ...location, limit: 32,
          ...(parts === undefined || parts === null ? {} : {
            after_row_position: BigInt(parts[1]!), after_char_offset: Number(parts[2]),
          }) })
        if (!object(page) || typeof page.text !== "string"
          || typeof page.has_more !== "boolean"
          || page.next_cursor !== null && typeof page.next_cursor !== "string")
          throw error("copy_session_raw", "Invalid raw-copy page from Conversation Store")
        if (page.has_more && (page.next_cursor === null || page.text.length === 0
          || page.next_cursor === cursor))
          throw error("copy_session_raw", "Raw-copy cursor failed to advance")
        return { text: page.text,
          ...(page.has_more ? { nextCursor: page.next_cursor } : {}) }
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
        // Fence new watcher work and drain already-running checks before
        // removing repo.json. Keep the watcher alive until commit: a failed
        // deletion must retain the original conversation's subscriptions.
        // Requests are separately fenced by requestCounts.
        try {
          await Promise.allSettled([...(readonlyChecks.get(owner.id) ?? [])])
          await modelWrites.get(owner.id)
          await accessWrites.get(owner.id)
          await displaySyncs.get(owner.id)
          await dispatcher.flush(owner.id)
          const hasTerminals = [...sends].some(([runId, candidate]) => candidate.activity.conversationId === owner.id
            && dispatcher.nativeCommands(owner.id, runId).length > 0)
          if (hasTerminals) {
            const network = selectedNetworks.get(owner.id)
            if (network === undefined) throw error("delete_conversation", "Owned terminal has no network policy")
            const stopped = await terminalCommand(owner, config.nativeExecutable, config.runtimePath, network,
              { operation: "terminal_shutdown" }, TerminalReplyAssembler,
              { error, object, isError: is_hh_error }, terminal && { endpoint: terminal.endpoint, address: terminal.address }, HubChannel.connect)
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
          for (const candidate of [...views.values()]) if (candidate.owner === owner.id) releaseView(candidate.id)
          sendFlow.forget(owner.id)
          interventionQueue.clear(owner.id)
          await sessionRows.forget(owner.id)
          knownRowIds.delete(owner.id)
          selectedNetworks.delete(owner.id)
          usages.delete(owner.id); errorNotices.delete(owner.id)
          for (const [id, candidate] of sends) if (candidate.activity.conversationId === owner.id) sends.delete(id)
          if (selectedId === owner.id) selectedId = owners.keys().next().value ?? ""
          // Deletion has already committed; a failed preference write must not
          // turn successful deletion into a failed UI confirmation.
          if (uiState.conversation() === owner.id) {
            try { await uiState.setConversation(selectedId || null) }
            catch (cause) { report(cause) }
          }
          emit({ type: "catalog", conversations: catalog() })
          return { deletedId: owner.id, conversations: catalog(), selectedId: selectedId || null }
        } finally { deleting.delete(owner.id) }
      }
      if (request.method === "panel_context") {
        const owner = ownerFor(request.conversationId)
        if (selectedId !== owner.id && (!config.modelRegistrationGrant || request.hostAuthorization !== config.modelRegistrationGrant))
          throw error("panel_context", "Panel conversation is not active")
        return { repositoryPath: owner.repositoryPath }
      }
      if (request.method === "models_reserve" || request.method === "models_register" || request.method === "models_unregister"
        || request.method === "models_refresh") {
        if (!config.modelRegistrationGrant || request.hostAuthorization !== config.modelRegistrationGrant)
          throw error("model_permission", "Model registration requires a Host-owned capability")
      }
      if (request.method === "vendor_conversation") {
        if (!config.modelRegistrationGrant || request.hostAuthorization !== config.modelRegistrationGrant)
          throw error("vendor_conversation", "Conversation API requires a Host-owned capability")
        if (request.action === "create") {
          if (!catalog().some(item => relative(item.repositoryPath, resolve(request.repositoryPath!)) === ""))
            throw error("vendor_conversation", "Repository is not registered in Chat Workspace", [{ repositoryPath: request.repositoryPath }])
          const owner = await createCatalogConversation(request.repositoryPath!, request.extensionId)
          return { conversationId: owner.id }
        }
        if (request.action === "repositories") return [...new Set(catalog().map(item => item.repositoryPath))]
          .map(path => ({ path, name: path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path }))
        if (request.action === "list" || request.action === "query") return queryVendorConversations(catalog(), {
          extensionId: request.extensionId,
          ...(request.repositoryPath === undefined ? {} : { repositoryPath: resolve(request.repositoryPath) }),
        })
        const owner = ownerFor(request.conversationId!)
        if (owner.chat_vendor?.extension_id !== request.extensionId)
          throw error("vendor_conversation", "Extension cannot control this conversation", [{ conversationId: owner.id }])
        if (request.action === "title") return owner.title
        return catalog().find(item => item.id === owner.id)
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
      if (request.method === "set_collapsed_repositories") {
        await uiState.setCollapsed(request.paths)
        return true
      }
      if (request.method === "set_ui_preferences") {
        await uiState.setPreferences(request.preferences)
        const preferences = uiState.preferences()
        emit({ type: "ui_preferences_changed", webKeywordColor: preferences.webKeywordColor ?? "" })
        return preferences
      }
      if (request.method === "bootstrap") return { conversations: catalog(),
        collapsedRepositories: uiState.collapsed(),
        uiPreferences: uiState.preferences(),
        ...(request.knownModelCatalogToken === modelState.modelCatalogToken ? {} : { models: modelState.models }),
        modelCatalogToken: modelState.modelCatalogToken, modelCatalogRevision: modelState.modelRevision, accessOptions: choices,
        selectedId, activeModelId: modelState.activeModelId, activeSends: [...sends.values()].map(candidate => candidate.activity)
          .filter(event => event.status === "running"),
        pendingWorkspaceAccess: [...workspaceApprovals.values()].map(item => item.approval),
        pendingExtensionDeploy: [...extensionApprovals.values()].map(item => item.approval),
        pendingTerminalUnsandboxed: [...terminalApprovals.values()].map(item => item.approval),
        persistenceIssues: [...deliveryIssues].map(([conversationId, issue]) => ({ conversationId, issue })) } satisfies BootstrapWire
      // Session lifecycle is owner-global, independent of the visible viewport.
      // Include completed/failed receipts so a missed terminal SSE event cannot
      // leave another conversation's navigation spinner running indefinitely.
      if (request.method === "activity_snapshot")
        return [...sends.values()].map(candidate => candidate.activity)
      if (request.method === "release_view") {
        const target = views.get(request.viewId)
        return target?.owner === request.conversationId ? releaseView(target.id) : false
      }
      if (request.method === "composer_snapshot") {
        const owner = ownerFor(request.conversationId)
        const view = views.get(request.viewId)
        // View identity fences late notifications from a closed/replaced
        // Composer. The last accepted snapshot survives navigation in RAM.
        if (!view || view.owner !== owner.id || !view.opened) return false
        modelState.validateModel(owner, { model_id: request.items.model_id as string,
          ...(typeof request.items.reasoning_effort === "string"
            ? { reasoning_effort: request.items.reasoning_effort } : {}) })
        if (!choices.some(choice => choice.id === request.items.access))
          throw error("composer_snapshot", "Unknown access selection", [{ access: request.items.access }])
        composerSnapshots.set(owner.id, { viewId: view.id, items: { ...request.items } })
        return true
      }
      if (request.method === "open") {
        const owner = ownerFor(request.conversationId)
        const view = views.get(request.viewId)
        if (view && view.owner !== owner.id) throw error("open", "View belongs to another conversation")
        // Send may reconfirm its existing view. Do not recover/flush SQLite,
        // rebuild the display index or reset the reader's cursor on that path.
        if (view?.owner === owner.id) {
          if (view.opening) return view.opening
          if (view.opened) return openModel(owner)
        }
        if (!request.secondary && primaryViewId) releaseView(primaryViewId)
        const next: View = { owner: owner.id, id: request.viewId,
          paging: createIndexedHistoryPaging((direction, anchorId, currentPage) =>
            readDisplayPage(owner, direction, anchorId, currentPage),
            () => rememberedRows(owner.id), () => sessionRows.isActive(owner.id), createTimelineWindow),
          loading: true, pending: [] }
        views.set(next.id, next)
        if (!request.secondary) { primaryViewId = next.id; selectedId = owner.id }
        const opening = (async () => {
          try {
            await compactionJobs.get(owner.id)
            await dispatcher.recover(owner.id)
            const selection = await openModel(owner)
            const change = await next.paging.open()
            if (views.get(next.id) === next) {
              if (!request.secondary) await uiState.setConversation(owner.id)
              emit({ type: "render", conversationId: owner.id, viewId: next.id, change })
            }
            next.opened = true
            scheduleCompaction(owner.id)
            return selection
          } finally {
            next.loading = false
            if (views.get(next.id) === next) for (const update of next.pending) publishView(next, update.row, update.initial)
            next.pending.length = 0
          }
        })()
        next.opening = opening
        try { return await opening }
        finally { next.opening = undefined }
      }
      if (request.method === "resync") {
        const target = views.get(request.viewId)
        // Older focus requests must never change the current conversation or
        // reset its paging cursor. The UI discards an obsolete response too.
        if (!target || target.owner !== request.conversationId || target.id !== request.viewId
          || target.loading) return null
        const owner = ownerFor(target.owner)
        const synced = await target.paging.sync()
        if (views.get(target.id) !== target || target.loading) return null
        return { conversationId: owner.id, viewId: target.id, ...synced,
          // Keep catch-up bounded even in a long-lived Desktop process.
          activities: [...sends.values()].filter(item => item.activity.conversationId === owner.id)
            .slice(-64).map(item => item.activity),
          // Retain the v2 resync field for older clients, but never maintain
          // or emit the retired free-floating status-row state.
          status: "", conversations: catalog(),
          errorNotices: errorNotices.get(owner.id) ?? [],
          persistenceIssue: deliveryIssues.get(owner.id) ?? null,
          ...(usages.has(owner.id) ? { usage: usages.get(owner.id)! } : {}),
        }
      }
      if (request.method === "get_access") {
        const owner = ownerFor(request.conversationId)
        await accessWrites.get(owner.id)
        return (await readAccess(owner.repositoryFile, owner.repositoryPath, choices, config.nativeExecutable)).id
      }
      if (request.method === "get_filesystem_mode") {
        const owner = ownerFor(request.conversationId)
        await accessWrites.get(owner.id)
        return readFilesystemMode(owner.repositoryFile, owner.repositoryPath, config.nativeExecutable)
      }
      if (request.method === "get_read_only_folders") {
        const owner = ownerFor(request.conversationId)
        return reconcileReadOnlyFolders(owner)
      }
      if (request.method === "set_read_only_folders") {
        const owner = ownerFor(request.conversationId)
        await sendTasks.get(owner.id)?.catch(() => undefined)
        const paths = await persistReadOnlyFolders(owner, request.paths)
        if (displayed(owner.id)) trackFolders(owner.id, owner.repositoryPath, paths)
        return paths
      }
      if (request.method === "get_host_loopback") {
        const owner = ownerFor(request.conversationId)
        await accessWrites.get(owner.id)
        return readHostLoopback(owner.repositoryFile, owner.repositoryPath, config.nativeExecutable)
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
      if (request.method === "pause" || request.method === "resume") {
        ownerFor(request.conversationId)
        const control = controls.get(request.conversationId)
        if (!control || control.sendId !== request.sendId || control.requested)
          throw error(request.method, "No matching active Session")
        const resume = request.method === "resume"
        if (resume ? control.pauseState !== "paused" : control.pauseState !== undefined)
          throw error(request.method, "Session cannot accept this Pause/Resume")
        const pending = resume ? "resuming" : "pausing"
        publishPauseState(request.conversationId, control.sendId, pending)
        let nativeSubmitted = false
        try {
          await control.ready
          if (controls.get(request.conversationId) !== control || control.requested)
            throw error(request.method, "Session ended before accepting control")
          const operation = resume ? control.resume : control.pause
          if (!operation) throw error(request.method, "Native Session control is unavailable")
          nativeSubmitted = true
          await operation()
        } catch (cause) {
          // Lost transport ACK is not proof that native rejected the control.
          // Keep pending until a native event or Session termination settles it.
          if (!nativeSubmitted && control.pauseState === pending)
            publishPauseState(request.conversationId, control.sendId, resume ? "paused" : "running")
          throw cause
        }
        return { accepted: true, sendId: control.sendId }
      }
      if (request.method === "cancel") return requestCancel(request.conversationId)
      if (request.method === "create") {
        const owner = await createCatalogConversation(request.repositoryPath)
        return { id: owner.id, repositoryPath: owner.repositoryPath }
      }
      if (request.method === "page") {
        const target = views.get(request.viewId)
        if (!target || target.owner !== request.conversationId || target.id !== request.viewId) return false
        // Only the next requested page is executed. Repeated/other-direction
        // requests while it is loading are dropped, never queued for later.
        if (target.loading) return false
        target.loading = true
        try {
          await compactionJobs.get(target.owner)
          const change = await target.paging.page(request.page)
          // Return the page mutation through this request, not an unrelated
          // SSE event that may be dropped during reconnect or view switching.
          if (views.get(target.id) !== target) return false
          return change
        } finally {
          target.loading = false
          if (views.get(target.id) === target) for (const update of target.pending) publishView(target, update.row, update.initial)
          target.pending.length = 0
          scheduleCompaction(target.owner)
        }
      }
      if (request.method !== "send") throw error("request", "Unsupported Desktop request")
      const accepted = await sendOwner.send(request.input)
      if (accepted.accepted) {
        const owner = ownerFor(request.input.conversationId ?? "")
        const previous = composerSnapshots.get(owner.id)
        composerSnapshots.set(owner.id, { viewId: previous?.viewId ?? "user-send",
          items: { ...request.input.items } })
      }
      return accepted
  }
  return {
    sendMessage,
    listConversations,
    async listExplorerDirectory(conversationId: string, path: string) {
      const owner = ownerFor(conversationId)
      const root = await realpath(owner.repositoryPath)
      if (typeof path !== "string" || !isAbsolute(path) || path.length > 32767 || path.includes("\0"))
        throw error("list_directory", "Expected an absolute directory path")
      const directory = await realpath(path)
      const part = relative(root, directory)
      if (part === ".." || part.startsWith(".." + sep) || isAbsolute(part))
        throw error("list_directory", "Directory is outside the active repository", [{ path }])
      if (!(await stat(directory)).isDirectory())
        throw error("list_directory", "Path is not a directory", [{ path }])
      const entries = await readdir(directory, { withFileTypes: true })
      const alphabetical = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
        || alphabetical.compare(a.name, b.name) || a.name.localeCompare(b.name))
      return entries.map(entry => ({
        name: entry.name, path: join(path, entry.name),
        type: entry.isSymbolicLink() ? "symlink" as const : entry.isDirectory() ? "directory" as const
          : entry.isFile() ? "file" as const : "other" as const,
      }))
    },
    fonts: customFonts,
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
      const bytes = await readImageAsset(owner.directory, { id, mime, size: info.size }, assetPath)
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
      for (const timer of compactionTimers.values()) clearTimeout(timer)
      compactionTimers.clear()
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear(); views.clear()
      rejectWorkspaceApprovals()
      rejectExtensionApprovals()
      rejectTerminalApprovals()
      for (const timer of deliveryTimers.values()) clearTimeout(timer)
      deliveryTimers.clear()
      const failures: HHError[] = []
      // Pending Desktop requests may themselves be waiting on a running
      // Session (e.g. an intervening message or a hung provider handoff).
      // Signal cancellation FIRST; waiting for these requests beforehand
      // would deadlock shutdown and make Desktop's Stop path ineffective.
      for (const owner of controls.keys()) {
        try { requestCancel(owner) }
        catch (cause) { failures.push(normalize_error(cause, { source: "desktop", operation: "shutdown_cancel" })) }
      }
      await Promise.allSettled(pendingRequests)
      await Promise.allSettled(tasks)
      for (const owner of controls.keys()) interventionQueue.clear(owner)
      const writes = await Promise.allSettled(modelWrites.values())
      for (const write of writes) if (write.status === "rejected")
        failures.push(normalize_error(write.reason, { source: "desktop", operation: "model_active" }))
      const permissions = await Promise.allSettled(accessWrites.values())
      for (const write of permissions) if (write.status === "rejected")
        failures.push(normalize_error(write.reason, { source: "desktop", operation: "access" }))
      const terminalOwners = new Set<string>()
      for (const [runId, candidate] of sends) {
        const owner = candidate.activity.conversationId
        if (dispatcher.nativeCommands(owner, runId).length) terminalOwners.add(owner)
      }
      for (const id of terminalOwners) {
        try {
          const owner = ownerFor(id)
          const network = selectedNetworks.get(id)
          if (network === undefined) throw error("close", "Owned terminal has no selected network policy")
          const value = await terminalCommand(owner, config.nativeExecutable, config.runtimePath, network,
            { operation: "terminal_shutdown" }, TerminalReplyAssembler,
            { error, object, isError: is_hh_error }, terminal && { endpoint: terminal.endpoint, address: terminal.address }, HubChannel.connect)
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
      sendFlow.clear()
      if (failures.length) throw { ...error("close", "Desktop resources did not close cleanly"), causes: failures }
    },
  }
}
