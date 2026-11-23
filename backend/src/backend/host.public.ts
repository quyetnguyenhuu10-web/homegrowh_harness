import { queryVendorConversations } from "@hh/conversation-list/vendor"
import { listConversations as listCatalogConversations } from "@hh/conversation-list"
import { invoke, resolvePlugin } from "./capability.js"
import { createHostHistory } from "./host.history.support_public.js"
import { createHostSend } from "./host.send.support_public.js"
import { createRootToolExecutionBridge } from "./root_tool_execution_bridge.js"
import { createSessionEventForwarder, type PresentationTransport } from "./session_event_forwarder.shared_leaf.js"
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
import { createHash, randomUUID } from "node:crypto"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import type { Access, ActiveModelSelection, Model, ExtensionModelRegistration, ChatRenderItem, ConversationActivityEvent, FileChangesRow, FileUndoResult,
  WorkspaceAccessApproval, ExtensionDeployApproval, TerminalUnsandboxedApproval } from "@hh/desktop-protocol/types"
import { createSessionApi, type PluginHandle, type PluginRegistry,
  type SessionEvent } from "@hh/desktop-session"
import type { SessionToolExecution, SessionOptions } from "@hh/desktop-session/types"
import { createToolEventDispatcher, durableSessionEvent, toolRowId,
  type TerminalInbox, type ToolRow } from "@hh/desktop-event-dispatcher"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { error, filesystemModes, isConfirmDraftRequestId, isRenderItem, isTextAppearance, object, type BootstrapWire, type DesktopRequest, type HostEvent } from "@hh/desktop-protocol"
import type { DesktopConfig } from "./config.contract.js";
import { createCatalog } from "./catalog.js"
import type { ConversationOwner } from "./host.owner.contract.js"
import type { ReadonlyFolderEvent } from "../readonly_folder_event.js"
import type { PrivateSessionFrame, ChatPreparedModel as ChatTransportPreparedModel } from "../server.contract.js"
import { createIndexedHistoryPaging, MAX_RENDER_ROWS } from "./paging.js"
import { createSessionRowRam } from "./session_row_ram.js"
import { createDisplayProjectionOwner } from "./display_projection.js"
import { createUiState } from "./ui_state.js"
import { imageUploadPolicy, readImageAsset, checkSendImages } from "./image_assets.js"
import { assetPath, storeAttachmentBytes } from "./attachment_store.js"
import { createGeneratedImageProjector } from "./generated_image_output.js"
import { createInterventionQueue } from "@hh/chat-client/intervention"
import { agentMessageText } from "./agent_message.js"
import { textRowId } from "./transcript_identity.shared_leaf.js"
import { createFirstAiRowClock } from "./first_ai_row.shared_leaf.js"

export { invoke, resolvePlugin } from "./capability.js";
/** Chat Workspace supplies this capability at composition time. The root
 * conversation catalog never imports a repository implementation. */
export type WorkspaceRepositoryPort = {
  list(): readonly { conversationId: string; repositoryPath: string; repositoryFile: string;
    modelDirectory: string; chat_vendor?: { extension_id: string } }[]
  get(id: string): { conversationId: string; repositoryPath: string; repositoryFile: string;
    modelDirectory: string; chat_vendor?: { extension_id: string } } | null
  readActiveModel(id: string): Promise<ActiveModelSelection | null>
  writeActiveModel(id: string, selection: ActiveModelSelection): Promise<void>
  close(): void
}
export type LegacyAddRepo = (workspace: string, id: string, databaseRoot: string,
  extensionId?: string) => Promise<{
    conversation_id: string; conversation_db_path: string; repo_json_path: string
  }>
export type LegacyCatalogPort = {
  readCatalog(databaseRoot: string, reader: typeof listCatalogConversations): Promise<ConversationOwner[]>
  createConversation(addRepo: LegacyAddRepo, databaseRoot: string, workspace: string,
    id?: string, extensionId?: string): Promise<ConversationOwner>
  renameConversation(owner: ConversationOwner, title: string, executable: string): Promise<string>
  removeConversation(databaseRoot: string, owner: ConversationOwner, executable: string): Promise<void>
}
export type WorkspaceModelCatalog = {
  extensionModels: {
    owns(modelId: string): boolean
    get(modelId: string): ExtensionModelRegistration | undefined
  }
  bootstrapCatalog(knownToken?: string): {
    models?: Model[]; modelCatalogToken: string; modelCatalogRevision: number; activeModelId: string }
  modelWrites: Map<string, Promise<void>>
  saveModel(owner: ConversationOwner, selection: ActiveModelSelection): Promise<void>
  openModel(owner: ConversationOwner): Promise<ActiveModelSelection>
  validateModel(owner: ConversationOwner, selection: ActiveModelSelection):
    ActiveModelSelection | Promise<ActiveModelSelection>
  cachedModelPlugin: PluginHandle
  readonly models: Model[]
  readonly activeModelId: string
  readonly modelRevision: number
  readonly modelCatalogToken: string
}
export type WorkspaceHostAdapters = {
  /** Workspace alone validates Host-only requests. Root merely forwards the
   * opaque capability and must never hold or compare the expected secret. */
  authorizeHostRequest?(authorization: string | undefined, operation: string): Promise<void>
  /** Chat Workspace service owns the parser/event/renderer; Root supplies only
   * the authenticated original SessionEvent HTTP stream and transport RPC. */
  presentation?: PresentationTransport
  /** Selection and repository linkage are commands owned by Chat Workspace.
   * Root receives only the completed projection required to run a Session. */
  initialSelectedId?: string
  /** Chat provides the full UI navigation projection. Root must not join it. */
  navigationSnapshot?(): { id: string; title: string; repositoryPath: string;
    chat_vendor?: { extension_id: string } }[]
  refreshNavigation?(): Promise<void>
  /** Chat-local navigation preference snapshot, never Root-owned persistence. */
  collapsedRepositories?(): string[]
  setCollapsedRepositories?(paths: string[]): Promise<void>
  createWorkspaceConversation?(repositoryPath: string, conversationId?: string, extensionId?: string):
    Promise<{ id: string; title: string; directory: string; databaseFile: string;
      link: { repositoryPath: string; repositoryFile: string; chat_vendor?: { extension_id: string } } }>
  selectWorkspaceConversation?(conversationId: string): Promise<void>
  deleteWorkspaceConversation?(conversationId: string): Promise<{ deletedId: string; selectedId: string | null }>
  readPermissionOptions(runtimePath: string, validation: {
    error: typeof error
    object: typeof object }): Promise<Access[]>
  createModelCatalog(config: DesktopConfig, modelPlugin: PluginHandle | null, protocols: unknown,
    emit: (event: HostEvent) => void, validation: {
      error: typeof error
      object: typeof object
      normalizeError: typeof normalize_error },
    workspaceStore?: WorkspaceRepositoryPort): Promise<WorkspaceModelCatalog>
  legacy?: { catalog: LegacyCatalogPort; addRepo: LegacyAddRepo }
}

/** Chat Backend resolves this once per Send and delivers it through the
 * trusted direct HTTP Session admission endpoint. Root retains it only
 * until the native Send has finished. */
type ChatPreparedModel = {
  staticConfig: NonNullable<SessionOptions["prepared_static_config"]>
  provider: string
  profile: { vendor: string; endpoint: string }
}

const displayProjection = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
type TerminalControlPlan =
  | { operation: "terminal_command"; action: "finish_early"; terminalId: string; message?: string }
  | { operation: "terminal_shutdown" }

/** Root authorizes the operation; only Chat's terminal owner can execute it.
 * No Root-local Named Pipe fallback exists, even without a Workspace owner. */
export async function routeRootTerminalControl(workspaceOwned: boolean,
  presentation: PresentationTransport | undefined,
  input: { conversationId: string; sendId?: string; plan: TerminalControlPlan }): Promise<unknown> {
  if (!workspaceOwned || !presentation)
    throw error("terminal_command", "Chat Workspace terminal control capability is unavailable")
  return presentation.call("executor.terminal_command", input)
}

export function requireRootTerminalStopped(value: unknown, operation: "delete_conversation" | "close"): void {
  if (!object(value) || value.stopped !== true)
    throw error(operation, "Terminal runtime did not confirm cleanup")
}
/** Chat Workspace package composition. Session owns request/tool orchestration.
 * emit() is a direct callback into the package-owned Renderer transport, never a Hub outbox.
 */
/** Chat Workspace package composition. Session owns request/tool orchestration.
 * emit() is a direct callback into the package-owned Renderer transport, never a Hub outbox.
 */
export async function createDesktopHost(config: DesktopConfig, registry: PluginRegistry,
  emit: (event: HostEvent) => void, terminal?: { inbox: TerminalInbox; endpoint: string; address: string },
  onReadonlyFolderEvent?: (event: ReadonlyFolderEvent) => void,
  workspaceStore?: WorkspaceRepositoryPort, adapters?: WorkspaceHostAdapters,
  publishSessionEvent?: (packet: PrivateSessionFrame) => void) {
  if (!workspaceStore && !adapters?.legacy)
    throw error("bootstrap", "Chat Workspace repository store is required")
  if (!adapters?.createModelCatalog)
    throw error("bootstrap", "Chat Workspace model catalog capability is required")
  if (workspaceStore && (!adapters?.createWorkspaceConversation || !adapters.deleteWorkspaceConversation
    || !adapters.selectWorkspaceConversation || !adapters.initialSelectedId
    || !adapters.navigationSnapshot || !adapters.refreshNavigation
    || !adapters.collapsedRepositories || !adapters.setCollapsedRepositories))
    throw error("bootstrap", "Chat Workspace conversation owner capabilities are required")
  const legacyCatalog = adapters?.legacy?.catalog
  const { readFlatCatalog, renameFlatConversation, removeFlatConversation } =
    createCatalog({ error, normalizeError: normalize_error })
  const catalogDbPath = config.catalogDbPath ?? join(config.databaseRoot, "catalog.sqlite")
  const joined = (flat: { id: string; title: string; directory: string; databaseFile: string },
    link: { repositoryPath: string; repositoryFile: string;
      chat_vendor?: { extension_id: string } }): ConversationOwner =>
    ({ ...flat, repositoryPath: link.repositoryPath, repositoryFile: link.repositoryFile,
      ...(link.chat_vendor ? { chat_vendor: link.chat_vendor } : {}) })
  const createCatalogOwner = async (repositoryPath: string, id = "new", extensionId?: string): Promise<ConversationOwner> => {
    if (!workspaceStore) return legacyCatalog!.createConversation(adapters!.legacy!.addRepo,
      config.databaseRoot, repositoryPath, id, extensionId)
    const created = await adapters!.createWorkspaceConversation!(repositoryPath, id, extensionId)
    return joined(created, created.link)
  }
  // Public capability handles are the only production and fixture dependency path.
  const database = await resolvePlugin<PluginHandle>(registry, "database.events")
  // Only standalone legacy tests inject a model plugin. The actual Root
  // Backend never resolves or reads Chat Workspace's model catalog.
  const modelPlugin = adapters.legacy
    ? await resolvePlugin<PluginHandle>(registry, "session.model") : null
  const sessionPlugin = await resolvePlugin<PluginHandle>(registry, "session.runtime")
  const choices = await adapters.readPermissionOptions(config.runtimePath, { error, object })
  const toolDocument: unknown = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const projectGeneratedImages = createGeneratedImageProjector(toolDocument)
  // Public resource owner composes the image MIME policy with the one durable
  // byte writer and native content-addressed path validator.
  const uploadImage = (directory: string, source: AsyncIterable<Uint8Array>) =>
    storeAttachmentBytes(directory, source, imageUploadPolicy, normalize_error)
  const checkImages = (directory: string, images: Parameters<typeof checkSendImages>[1]) =>
    checkSendImages(directory, images, assetPath)
  // The original Tool Status document is the shared immutable selector
  // contract. Root can derive the DB delta filter locally; Chat owns the
  // actual projection and starts its SSE reader at its own bootstrap.
  const payloadTypesValue = displayProjection.displayPayloadTypes(toolDocument)
  if (!Array.isArray(payloadTypesValue)
    || payloadTypesValue.some(item => typeof item !== "string" || !item))
    throw error("presentation", "Workspace returned invalid original Tool Status event selectors")
  const payloadTypes: string[] = payloadTypesValue
  const tokenDocument: unknown = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))
  const protocols: unknown = JSON.parse(await readFile(config.protocolPath, "utf8"))
  const uiState = await createUiState(config.databaseRoot, isTextAppearance)
  const modelState = await adapters.createModelCatalog(config, modelPlugin, protocols, emit,
    { error, object, normalizeError: normalize_error }, workspaceStore)
  const { extensionModels, modelWrites,
    saveModel, openModel, cachedModelPlugin } = modelState
  const restoredOwners = workspaceStore
    ? (await readFlatCatalog(config.databaseRoot, catalogDbPath)).map(flat => {
      const link = workspaceStore.get(flat.id)
      if (!link) throw error("catalog", "Root conversation is missing its Chat Workspace repository link",
        [{ conversationId: flat.id }])
      return joined(flat, link)
    })
    : await legacyCatalog!.readCatalog(config.databaseRoot, listCatalogConversations)
  const owners = new Map(restoredOwners.map(owner => [owner.id, owner]))
  if (workspaceStore) for (const link of workspaceStore.list())
    if (!owners.has(link.conversationId)) throw error("catalog", "Chat Workspace link has no root conversation",
      [{ conversationId: link.conversationId }])
  let selectedId = workspaceStore ? adapters!.initialSelectedId! : config.conversationId
  if (!workspaceStore && selectedId === "auto") {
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
  if (workspaceStore && !owners.has(selectedId))
    throw error("bootstrap", "Chat Workspace selected a conversation missing from the linked Root projection",
      [{ conversationId: selectedId }])
  if (!workspaceStore && (selectedId === "new" || !owners.has(selectedId))) {
    const created = await createCatalogOwner(config.workspace, selectedId)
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
  const sendTasks = new Map<string, Promise<void>>()
  // Only a trusted direct Chat→Root Session admission can populate a route.
  // The native endpoint below is Root-local: Chat never sends its machine's
  // Named Pipe to Root. Tool execution requests cross SSE and HTTP instead.
  const trustedToolExecution = new Map<string, SessionToolExecution>()
  const pendingToolRequests = new Map<string, {
    operation: "executor.tool_dispatch" | "executor.tool_finish"
    args: Record<string, unknown>
    resolve(value: unknown): void
    reject(cause: unknown): void
  }>()
  const finishedToolRequests = new Map<string, string>()
  const toolTransport = (operation: "executor.tool_dispatch" | "executor.tool_finish",
    args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    if (signal.aborted)
      return Promise.reject(error("tool_request", "Root Session tool route is closed"))
    if (!publishSessionEvent || !object(args.packet)
      || typeof args.conversationId !== "string" || typeof args.sendId !== "string")
      return Promise.reject(error("tool_request", "Root tool SSE transport is unavailable"))
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const fail = (cause: unknown) => {
        signal.removeEventListener("abort", abort)
        pendingToolRequests.delete(requestId)
        reject(cause)
      }
      const abort = () => fail(error("tool_request", "Root Session tool route is closed"))
      pendingToolRequests.set(requestId, { operation, args, reject: fail, resolve: value => {
        signal.removeEventListener("abort", abort)
        resolve(value)
      } })
      signal.addEventListener("abort", abort, { once: true })
      try {
        publishSessionEvent({ kind: "tool_request", requestId,
          conversationId: args.conversationId as string,
          sendId: args.sendId as string, operation, args })
      } catch (cause) {
        fail(cause)
      }
    })
  }
  const abandonToolRequests = (conversationId: string, sendId: string) => {
    for (const [requestId, pending] of pendingToolRequests) {
      if (pending.args.conversationId !== conversationId || pending.args.sendId !== sendId) continue
      pendingToolRequests.delete(requestId)
      pending.reject(error("tool_result", "Native Session closed before the pending tool reply"))
    }
  }
  const rootToolBridge = workspaceStore && publishSessionEvent
    ? createRootToolExecutionBridge({ nativeExecutable: config.nativeExecutable,
      callWorkspace: toolTransport }) : undefined
  const trustedModels = new Map<string, ChatPreparedModel>()
  const trustedSendKey = (conversationId: string, sendId: string) =>
    JSON.stringify([conversationId, sendId])
  // Internal next-Send admission has already reserved the conversation. Its
  // exact reservation must be consumed by Chat's authenticated reverse Send.
  const trustedReservations = new Map<string, { conversationId: string; sendId: string }>()
  const undoTasks = new Map<string, Promise<void>>()
  const undoRoutes = new Map<string, { sendId: string; runId: string }>()
  const deleting = new Set<string>()
  // A successful Root flat deletion can be acknowledged again if Chat's
  // subsequent metadata unlink failed and the client retries the same ID.
  const flatDeletionReceipts = new Set<string>()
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
  const releaseView = (id: string) => {
    const target = views.get(id)
    if (!target) return false
    views.delete(id)
    target.pending.length = 0
    if (primaryViewId === id) primaryViewId = undefined
    // A closed sidebar no longer pins its 120-row range in the single owner
    // timeline; the next durable cleanup can release those DB-backed rows.
    scheduleCompaction(target.owner)
    return true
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
  const dispatcher = adapters?.presentation && publishSessionEvent
    ? createSessionEventForwarder({ presentation: adapters.presentation,
      publish: publishSessionEvent, report: (cause, owner) => { report(cause, owner) },
      closePresentation: false })
    : createToolEventDispatcher({ document: toolDocument, database,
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
  const terminalControl = (owner: ConversationOwner, plan: TerminalControlPlan,
    _operation: string, sendId?: string) =>
    routeRootTerminalControl(!!workspaceStore, adapters?.presentation, {
      conversationId: owner.id, ...(sendId === undefined ? {} : { sendId }), plan,
    })
  // Split mode: this is only a confirmed Chat-owned presentation snapshot.
  // Root still keeps runtime owners for active Session routing, but NEVER
  // assembles a repository-grouped navigation catalog from those owners.
  const catalog = () => workspaceStore ? adapters!.navigationSnapshot!()
    : [...owners.values()].map(({ id, repositoryPath, title, chat_vendor }) =>
      ({ id, repositoryPath, title, ...(chat_vendor ? { chat_vendor } : {}) }))
  // Both ordinary UI and authenticated vendors use this one creation branch.
  const createCatalogConversation = async (repositoryPath: string, extensionId?: string) => {
    const owner = await createCatalogOwner(repositoryPath, "new", extensionId)
    owners.set(owner.id, owner)
    emit({ type: "catalog", conversations: catalog() })
    return owner
  }
  let hasUnsealedDuration: (owner: string) => boolean = () => false
  const { displaySyncs, readDisplayPage, ensureDisplayCache } = createHostHistory({
    database, toolDocument, payloadTypes, locationFor, sessionRows, idsFor, display: displayProjection,
    ...(adapters.presentation && publishSessionEvent ? {
      remoteProjectDelta: async (conversationId: string, events: readonly unknown[],
        terminals: readonly { terminal_id: string; command_id: number; revision: string }[]) => {
        const result = await adapters.presentation!.call("presentation.displayDelta",
          { conversationId, events: [...events], terminals: [...terminals] })
        if (!object(result) || !Array.isArray(result.rows) || !Array.isArray(result.tools))
          throw error("history", "Workspace returned invalid original display projection")
        return result as { rows: { id: string; row: ChatRenderItem }[]; tools: unknown[] }
      },
    } : {}),
    dbRoot: config.databaseRoot, catalogDbPath, repoFor: owner => workspaceStore ? "" : basename(dirname(owner.directory)),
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
    createImageGenerationHandle, createRetryHandle, uploadImage,
    durableSessionEvent, toolRowId, display: displayProjection,
    attachMcpReferences,
    createTranscriptPorts: document => ({
      parser: createTokenDeltaParser(document),
      accumulator: createTextTranscript({ rowId: input =>
        textRowId(input.conversationId, input.sendId, input.streamId, input.channel) }),
      error, object,
    }),
    ...(adapters?.presentation && publishSessionEvent
      ? { presentation: adapters.presentation } : {}),
    protocol: { error, filesystemModes, object, normalizeError: normalize_error, isError: is_hh_error },
    config, database, sessionPlugin, registryWithOwnership,
    dispatcher, choices, tokenDocument, projectGeneratedImages,
    interventionQueue, controls, workspaceApprovals, extensionApprovals, terminalApprovals, runtimes,
    selectedNetworks, usages, terminal, closing: () => closing, emit, locationFor,
    idsFor,
    persistFirstTitle: async (owner, title) => {
      if (workspaceStore) {
        await renameFlatConversation(catalogDbPath, owner, title)
        await adapters!.refreshNavigation!()
      }
      else await legacyCatalog!.renameConversation(owner, title, config.nativeExecutable)
    },
    preparedToolExecution: (conversationId: string, sendId: string): SessionToolExecution => {
      const route = trustedToolExecution.get(trustedSendKey(conversationId, sendId))
      if (!route) throw error("tool_executor_start", "Chat Workspace did not prepare this Send's executor",
        [{ conversationId, sendId }])
      return route
    },
    preparedModel: (conversationId: string, sendId: string): ChatPreparedModel => {
      const value = trustedModels.get(trustedSendKey(conversationId, sendId))
      if (!value) throw error("session_config", "Chat Backend did not register this Send's model configuration",
        [{ conversationId, sendId }])
      return value
    },
    nextInterventionEventSequence, render, markFirstAiRow, flushFirstAiRow,
    firstAiRowAtMs: (owner: string, sendId: string) => firstAiStarts.get(firstAiEventKey(owner, sendId)),
    report,
    finishWorkspaceApproval, finishExtensionApproval, finishTerminalApproval, rejectWorkspaceApprovals,
    rejectExtensionApprovals, rejectTerminalApprovals, catalog, publishPauseState, sendMessage, listConversations,
    maxRequestRetries: () => uiState.preferences().maxRequestRetries ?? 0,
  })
  hasUnsealedDuration = sendFlow.hasPendingDuration
  refreshFinalizedOnPersistence = sendFlow.refreshFinalized
  const dispatchChatPreparedSend = async (input: Extract<DesktopRequest, { method: "send" }>["input"]) => {
    if (!adapters?.presentation)
      throw error("send", "Chat Workspace executor transport is unavailable")
    const result = await adapters.presentation.call("executor.send", {
      request: { method: "send", input },
    })
    if (!object(result) || typeof result.accepted !== "boolean" || result.sendId !== input.id)
      throw error("send", "Chat Workspace returned invalid Send admission",
        [{ conversationId: input.conversationId, sendId: input.id }])
    return result as { accepted: boolean; sendId: string }
  }
  const sendOwner = createSendRequestOwner({ ownerFor, sends, active, controls,
    undoTasks, sendTasks, tasks, sessionRows, flow: sendFlow,
    isClosing: () => closing,
    validateModel: async (owner, input) => { if (owner.chat_vendor) await modelState.validateModel(owner, {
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
      const trustedKey = trustedSendKey(ownerId, draft.id)
      if (workspaceStore) trustedReservations.set(trustedKey, reservation)
      const task = (async () => {
        try {
          const owner = ownerFor(ownerId)
          const snapshot = fromAgent ? composerSnapshots.get(ownerId)?.items : undefined
          if (fromAgent && !snapshot)
            throw error("SendMessage", "Existing target conversation has no Composer selection snapshot; open it first")
          const model = snapshot ? null : await openModel(owner)
          if (closing) { interventionQueue.clear(ownerId); return }
          // Text only: never replay the previous Send's images/references or
          // stale filesystem/loopback overrides. Missing permission fields are
          // resolved from repo.json by the normal locked Send commit.
          const input = { type: "send" as const, id: draft.id,
            conversationId: ownerId, text: draft.text,
            items: snapshot ? { ...snapshot } : { ...model } }
          const receipt = workspaceStore
            ? await dispatchChatPreparedSend(input)
            : await sendOwner.send(input, reservation)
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
        } finally {
          trustedReservations.delete(trustedKey)
          sendOwner.releaseReservation(reservation)
        }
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
      target = await createCatalogOwner(source.repositoryPath, message.conversationId)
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
    const trustedKey = trustedSendKey(target.id, message.id)
    if (workspaceStore) trustedReservations.set(trustedKey, reservation)
    try {
      // Newly created targets keep the original sender-model inheritance.
      // Existing targets use the same unsent choices as their Composer Send.
      // Do not read saved model_active.json or silently choose the default.
      const snapshot = created ? undefined : composerSnapshots.get(target.id)?.items
      if (!created && !snapshot)
        throw error("SendMessage", "Existing target conversation has no Composer selection snapshot; open it first")
      const model = created ? await openModel(target) : null
      if (closing) throw error("SendMessage", "Chat Workspace is closing")
      const input = { type: "send" as const, id: message.id,
        conversationId: target.id, text,
        items: snapshot ? { ...snapshot } : { ...model } }
      const accepted = workspaceStore
        ? await dispatchChatPreparedSend(input)
        : await sendOwner.send(input, reservation)
      if (!accepted.accepted) throw error("SendMessage", "Normal user Send was not admitted")
      if (created) composerSnapshots.set(target.id, { viewId: "agent-created",
        items: { ...model } })
      return receipt("send")
    } finally {
      trustedReservations.delete(trustedKey)
      sendOwner.releaseReservation(reservation)
    }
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
          || !await dispatcher.ownsActiveTerminalRun(owner.id, request.sendId, request.toolCallId, request.terminalId))
          throw { source: "chat_workspace", operation: "terminal_finish_early", type: "state_error",
            message: "TerminalRun is no longer active or does not belong to this Send",
            data: [{ conversationId: owner.id, sendId: request.sendId,
              toolCallId: request.toolCallId, terminalId: request.terminalId }], causes: [] } satisfies HHError
        return terminalControl(owner,
          { operation: "terminal_command", action: "finish_early", terminalId: request.terminalId,
            ...(request.message === undefined ? {} : { message: request.message }) },
          "terminal_finish_early", request.sendId)
      }
      if (request.method === "undo_files") {
        // The independently running Chat command endpoint owns physical Undo.
        // Its first progress receipt registers a matching Root-native fence;
        // confirmation or an authenticated abort releases the exact route.
        throw error("file_undo", "Undo must be initiated by the Chat Backend command endpoint")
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
        const title = workspaceStore
          ? await renameFlatConversation(catalogDbPath, owner, request.title)
          : await legacyCatalog!.renameConversation(owner, request.title, config.nativeExecutable)
        owner.title = title
        if (workspaceStore) await adapters!.refreshNavigation!()
        emit({ type: "catalog", conversations: catalog() })
        return { renamedId: owner.id, title, conversations: catalog() }
      }
      if (request.method === "delete_conversation") {
        const owner = ownerFor(request.conversationId)
        if (deleting.has(owner.id) || active.has(owner.id) || requestCounts.has(owner.id)
          || hasUnsealedDuration(owner.id))
          throw error("delete_conversation", "Hội thoại đang được sử dụng hoặc chưa chốt xong SQLite. Hãy thử lại sau.", [{ conversationId: owner.id }])
        deleting.add(owner.id)
        // Fence new watcher work and drain already-running checks before
        // removing repo.json. Keep the watcher alive until commit: a failed
        // deletion must retain the original conversation's subscriptions.
        // Requests are separately fenced by requestCounts.
        try {
          await modelWrites.get(owner.id)
          await displaySyncs.get(owner.id)
          await dispatcher.flush(owner.id)
          let hasTerminals = false
          for (const [runId, candidate] of sends)
            if (candidate.activity.conversationId === owner.id
              && (await dispatcher.nativeCommands(owner.id, runId)).length > 0) {
              hasTerminals = true
              break
            }
          if (hasTerminals) {
            const stopped = await terminalControl(owner, { operation: "terminal_shutdown" }, "delete_conversation")
            requireRootTerminalStopped(stopped, "delete_conversation")
          }
          const runtimeId = runtimes.get(owner.id)
          if (runtimeId !== undefined) {
            await invoke(sessionPlugin, "close_runtime", { runtime_id: runtimeId })
            runtimes.delete(owner.id)
          }
          await dispatcher.flush(owner.id)
          // Root deletes only its flat catalog row/history directory. The
          // independently running Chat Workspace will unlink repo metadata
          // AFTER receiving this successful Root deletion receipt.
          if (workspaceStore)
            await removeFlatConversation(config.databaseRoot, catalogDbPath, owner)
          else await legacyCatalog!.removeConversation(config.databaseRoot, owner, config.nativeExecutable)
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
          if (!workspaceStore && uiState.conversation() === owner.id) {
            try { await uiState.setConversation(selectedId || null) }
            catch (cause) { report(cause) }
          }
          if (!workspaceStore) emit({ type: "catalog", conversations: catalog() })
          return { deletedId: owner.id, conversations: catalog(), selectedId: selectedId || null }
        } finally { deleting.delete(owner.id) }
      }
      if (request.method === "panel_context") {
        const owner = ownerFor(request.conversationId)
        if (selectedId !== owner.id) {
          if (!adapters.authorizeHostRequest)
            throw error("panel_context", "Chat Workspace Host authorization is unavailable")
          await adapters.authorizeHostRequest(request.hostAuthorization, "panel_context")
        }
        return { repositoryPath: owner.repositoryPath }
      }
      if (request.method === "vendor_conversation") {
        if (!adapters.authorizeHostRequest)
          throw error("vendor_conversation", "Chat Workspace Host authorization is unavailable")
        await adapters.authorizeHostRequest(request.hostAuthorization, request.method)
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
      if (request.method === "mcp_list" || request.method === "mcp_create" || request.method === "mcp_connect") {
        // Chat owns the MCP manager and its direct Desktop command endpoint.
        // Root has no MCP connection to invoke on behalf of a UI request.
        throw error("mcp", "MCP requests must be sent to Chat Backend")
      }
      if (request.method === "set_collapsed_repositories") {
        if (workspaceStore)
          throw error("navigation", "Repository navigation preferences are owned by Chat Backend")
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
        collapsedRepositories: workspaceStore ? adapters!.collapsedRepositories!() : uiState.collapsed(),
        uiPreferences: uiState.preferences(),
        ...modelState.bootstrapCatalog(request.knownModelCatalogToken), accessOptions: choices,
        selectedId, activeSends: [...sends.values()].map(candidate => candidate.activity)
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
        await modelState.validateModel(owner, { model_id: request.items.model_id as string,
          ...(typeof request.items.reasoning_effort === "string"
            ? { reasoning_effort: request.items.reasoning_effort } : {}) })
        if (["access", "filesystem_mode", "host_loopback", "read_only_folders",
          "tool_definitions", "tools", "write_paths"].some(key => Object.hasOwn(request.items, key)))
          throw error("composer_snapshot", "Composer snapshot must contain model selection only")
        composerSnapshots.set(owner.id, { viewId: view.id, items: {
          model_id: request.items.model_id,
          ...(typeof request.items.reasoning_effort === "string"
            ? { reasoning_effort: request.items.reasoning_effort } : {}),
        } })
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
              if (!request.secondary && workspaceStore)
                await adapters!.selectWorkspaceConversation!(owner.id)
              if (!request.secondary && !workspaceStore) await uiState.setConversation(owner.id)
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
      const conversationId = request.input.conversationId ?? ""
      const trustedKey = trustedSendKey(conversationId, request.input.id)
      if (workspaceStore && !trustedToolExecution.has(trustedKey))
        throw error("send", "Chat Workspace must prepare the executor before Root admits a Send",
          [{ conversationId, sendId: request.input.id }])
      const accepted = await sendOwner.send(request.input,
        workspaceStore ? trustedReservations.get(trustedKey) : undefined)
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
    /** Chat has already committed the flat identity, linked its repository,
     * and delivered the ordered navigation projection. Root installs only its
     * own native/SQLite conversation handle after reconciling all three. */
    async installWorkspaceConversation(conversationId: string): Promise<{ conversationId: string }> {
      if (!workspaceStore || closing || typeof conversationId !== "string"
        || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(conversationId))
        throw error("conversation_install", "Invalid Chat conversation install request",
          [{ conversationId }])
      if (owners.has(conversationId) || deleting.has(conversationId))
        throw error("conversation_install", "Conversation is already owned or being deleted",
          [{ conversationId }])
      const flat = (await readFlatCatalog(config.databaseRoot, catalogDbPath))
        .filter(entry => entry.id === conversationId)
      const link = workspaceStore.get(conversationId)
      const navigation = catalog().filter(item => item.id === conversationId)
      if (flat.length !== 1 || !link || link.conversationId !== conversationId
        || navigation.length !== 1 || navigation[0]!.repositoryPath !== link.repositoryPath
        || navigation[0]!.title !== flat[0]!.title
        || navigation[0]!.chat_vendor?.extension_id !== link.chat_vendor?.extension_id)
        throw error("conversation_install", "Flat SQLite and Chat Workspace catalog disagree",
          [{ conversationId }])
      // A concurrent Root removal or installation cannot install a stale
      // owner after the asynchronous SQLite read completed.
      if (closing || owners.has(conversationId) || deleting.has(conversationId))
        throw error("conversation_install", "Conversation changed while installing its owner",
          [{ conversationId }])
      owners.set(conversationId, joined(flat[0]!, link))
      emit({ type: "catalog", conversations: catalog() })
      return { conversationId }
    },
    /** Undo is physically owned by Chat. On failure it explicitly clears its
     * existing native Send fence; retrying after a lost ACK is idempotent. */
    abortChatUndo(conversationId: string, sendId: string): boolean {
      const owner = ownerFor(conversationId)
      const route = undoRoutes.get(owner.id)
      if (!workspaceStore) throw error("file_undo", "Chat-owned Undo requires a linked Workspace")
      if (!route) return true
      if (route.sendId !== sendId || !undoTasks.has(owner.id))
        throw error("file_undo", "Cannot abort another Send's Undo reservation",
          [{ conversationId: owner.id, sendId }])
      undoRoutes.delete(owner.id)
      undoTasks.delete(owner.id)
      return true
    },
    /** Chat runs native edit_file and reports already-persisted local manifest
     * updates. Root only forwards the original file_undo_update projection into
     * the existing EventPort/DB pipeline, scoped to one active Undo request. */
    async fileUndoProgress(input: { conversationId: string; sendId: string;
      phase: "start" | "result" | "complete" | "confirmed";
      row: unknown; result?: unknown }): Promise<boolean> {
      if (!workspaceStore || !["start", "result", "complete", "confirmed"].includes(input.phase)
        || !isRenderItem(input.row) || input.row.type !== "file_changes"
        || input.row.conversationId !== input.conversationId
        || input.row.sendId !== input.sendId
        || input.row.id !== `file-changes:${input.conversationId}:${input.sendId}`)
        throw error("file_undo", "Chat returned a mismatched Undo progress receipt")
      if (input.phase === "result" && (!object(input.result)
        || typeof input.result.path !== "string" || typeof input.result.ok !== "boolean"))
        throw error("file_undo", "Chat returned an invalid native Undo file result")
      if (input.phase !== "result" && input.result !== undefined)
        throw error("file_undo", "Unexpected Undo file result outside native result stage")
      const owner = ownerFor(input.conversationId)
      let route = undoRoutes.get(owner.id)
      if (input.phase === "start") {
        if (route || closing || deleting.has(owner.id) || active.has(owner.id)
          || undoTasks.has(owner.id))
          throw { source: "chat_workspace", operation: "file_undo", type: "state_error",
            message: "Cannot Undo during an active Send or Undo", data: [{ conversationId: owner.id }],
            causes: [] } satisfies HHError
        if (!/^(?:[a-zA-Z0-9_-]{1,160}|tool-send:[a-f0-9]{64})$/.test(input.sendId))
          throw error("file_undo", "Invalid Undo Send identity",
            [{ conversationId: owner.id, sendId: input.sendId }])
        // Chat is already holding its local Undo task. Root registers only
        // the synchronous native Send/Undo admission fence and progress route.
        route = { sendId: input.sendId, runId: `undo-${input.sendId}-${randomUUID()}` }
        undoRoutes.set(owner.id, route)
        undoTasks.set(owner.id, Promise.resolve())
      }
      if (!route || route.sendId !== input.sendId || !undoTasks.has(owner.id))
        throw error("file_undo", "Chat returned progress without a matching Undo reservation",
          [{ conversationId: owner.id, sendId: input.sendId }])
      const runId = input.phase === "confirmed"
        ? `undo-confirmed-${input.sendId}-${route.runId}` : route.runId
      dispatcher.sessionBuffer(input.conversationId, runId).push({
        kind: "event", sequence: nextInterventionEventSequence(),
        timestamp_ms: Date.now(), source: "chat_workspace", level: 2, type: "file_undo_update",
        references: [{ type: "desktop_run_id", value: runId }],
        data: { row: input.row },
      } satisfies SessionEvent)
      await dispatcher.checkpointSession(input.conversationId, runId)
      await render(input.conversationId, input.row)
      if (input.phase === "result")
        emit({ type: "file_undo_result", conversationId: input.conversationId,
          sendId: input.sendId, result: input.result as FileUndoResult })
      if (input.phase === "confirmed")
        emit({ type: "file_undo_finished", conversationId: input.conversationId, sendId: input.sendId })
      if (input.phase === "confirmed") {
        // Durable confirmation has reached Root DB and UI. Release this
        // exact Undo fence so a subsequent Send can be admitted.
        undoRoutes.delete(owner.id)
        undoTasks.delete(owner.id)
      }
      return true
    },
    /** Chat pushes native progress over HTTP for this pending Root request. */
    toolProgress(packet: Record<string, unknown>): Promise<boolean> {
      if (!rootToolBridge)
        return Promise.reject(error("tool_dispatch_event", "Native Root tool transport is unavailable"))
      return rootToolBridge.progress(packet)
    },
    /** Chat submits exactly one native packet for a Root-issued SSE request.
     * HTTP is only a transport; the native Session still authors EventPort. */
    toolResult(input: Record<string, unknown>): boolean {
      const { requestId, conversationId, sendId, operation, packet } = input
      const callRoute = ["turnId", "toolIndex", "toolCallId"] as const
      if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/.test(requestId)
        || typeof conversationId !== "string" || typeof sendId !== "string"
        || (operation !== "executor.tool_dispatch" && operation !== "executor.tool_finish")
        || !object(packet) || Object.keys(input).some(key =>
          !["requestId", "conversationId", "sendId", "operation", "packet", ...callRoute].includes(key))
        || callRoute.some(key => operation === "executor.tool_dispatch"
          ? typeof input[key] !== "string" || !input[key] : Object.hasOwn(input, key)))
        throw error("tool_result", "Invalid Chat tool result transport envelope")
      const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex")
      const pending = pendingToolRequests.get(requestId)
      if (!pending) {
        if (finishedToolRequests.get(requestId) === fingerprint) return true
        throw error("tool_result", "Unknown or stale Native Session tool request")
      }
      if (pending.operation !== operation
        || pending.args.conversationId !== conversationId
        || pending.args.sendId !== sendId || !object(pending.args.packet)
        || pending.args.packet.id !== packet.id
        || callRoute.some(key => pending.args[key] !== input[key]))
        throw error("tool_result", "Tool result belongs to another pending Native Session call")
      pendingToolRequests.delete(requestId)
      finishedToolRequests.set(requestId, fingerprint)
      if (finishedToolRequests.size > 2048)
        finishedToolRequests.delete(finishedToolRequests.keys().next().value!)
      pending.resolve(packet)
      return true
    },
    /** Chat sends Session Config; Root owns the local Session-to-router IPC. */
    async sendTrusted(request: DesktopRequest, model: ChatTransportPreparedModel):
      Promise<{ accepted: boolean; sendId: string }> {
      if (request.method !== "send" || !request.input
        || typeof request.input.conversationId !== "string"
        || typeof request.input.id !== "string")
        throw error("send", "Trusted Workspace Send requires a valid Send request")
      if (!object(model) || !object(model.staticConfig)
        || !object(model.staticConfig.model) || !object(model.staticConfig.protocol)
        || !object(model.staticConfig.context) || !object(model.staticConfig.tools)
        || !object(model.staticConfig.conversation) || !object(model.staticConfig.runtime)
        || typeof model.provider !== "string" || !model.provider
        || !object(model.profile) || typeof model.profile.vendor !== "string"
        || !model.profile.vendor || typeof model.profile.endpoint !== "string"
        || !model.profile.endpoint
        || model.staticConfig.model.id !== request.input.items.model_id
        || model.staticConfig.model.reasoning_effort !== request.input.items.reasoning_effort)
        throw error("send", "Chat Backend registered an invalid or mismatched model configuration")
      // These are Root-owned filesystem resources, not transport metadata.
      // Accept neither Chat's local paths nor an extra, unreviewed native
      // policy field; reconstruct the exact Root-local configuration below.
      if (Object.keys(model.staticConfig.protocol).some(field =>
        field !== "include_thinking_in_history")
        || Object.keys(model.staticConfig.runtime).some(field =>
          field !== "session_timeout_ms"))
        throw error("send", "Chat may not supply Root-local protocol or runtime paths")
      const preparedStaticConfig: NonNullable<SessionOptions["prepared_static_config"]> = {
        ...structuredClone(model.staticConfig),
        protocol: { ...model.staticConfig.protocol, registry_path: config.protocolPath },
        runtime: { ...model.staticConfig.runtime, runtime_path: config.runtimePath },
      }
      if (!rootToolBridge)
        throw error("send", "Root native tool request SSE transport is unavailable")
      const owner = ownerFor(request.input.conversationId)
      const sendId = request.input.id
      const key = trustedSendKey(owner.id, sendId)
      if (trustedToolExecution.has(key))
        throw error("send", "Trusted executor route is already registered for this Send",
          [{ conversationId: owner.id, sendId }])
      const rootRoute = await rootToolBridge.start(owner.id, sendId)
      trustedToolExecution.set(key, rootRoute)
      trustedModels.set(key, { ...structuredClone(model), staticConfig: preparedStaticConfig })
      let admitted = false
      try {
        const reply = await handleRequest(request)
        if (!object(reply) || typeof reply.accepted !== "boolean" || reply.sendId !== sendId)
          throw error("send", "Root Send returned an invalid admission acknowledgement")
        if (!reply.accepted) {
          abandonToolRequests(owner.id, sendId)
          rootToolBridge.finish(owner.id, sendId)
          trustedToolExecution.delete(key)
          trustedModels.delete(key)
          return { accepted: false, sendId }
        }
        admitted = true
        // A very short Send may finish and start an automatically queued
        // successor before the admission acknowledgement is returned. Never
        // attach the successor's task to this Send's completion publisher.
        const stillRunning = sends.get(sendId)?.activity.status === "running"
        const ownedTask = stillRunning ? sendTasks.get(owner.id) : undefined
        // runOwnedSend.unresolved() can settle its Promise while leaving the
        // native runtime or failed handoff still owned. In that state the
        // admission WAS accepted, but no terminal proof may be published.
        // Preserve the IPC route and let Chat wait for an actual terminal
        // marker instead of treating an admitted Send as an admission error.
        if (stillRunning && !ownedTask) return { accepted: true, sendId }
        const task = ownedTask ?? Promise.resolve()
        void task.then(() => {
          const result = sends.get(sendId)?.activity
          // runOwnedSend can resolve via unresolved() without native closure
          // or a successful DB/RAM handoff. Its terminal activity is only
          // emitted AFTER both have succeeded; finalize then releases this
          // exact Send's control/active identity. A queued successor may
          // already own the conversation, so never inspect its runtime as
          // evidence for the previous Send.
          if (!result || result.conversationId !== owner.id
            || result.status !== "completed" && result.status !== "failed"
            || active.get(owner.id) === sendId || controls.get(owner.id)?.sendId === sendId)
            return
          // Root revokes its own native route before Chat releases its lease.
          abandonToolRequests(owner.id, sendId)
          rootToolBridge.finish(owner.id, sendId)
          if (trustedToolExecution.get(key) === rootRoute) trustedToolExecution.delete(key)
          trustedModels.delete(key)
          publishSessionEvent?.({ kind: "send_finished", conversationId: owner.id,
            sendId, status: result.status })
        }).catch(cause => { report(cause, owner.id) })
        return { accepted: true, sendId }
      } catch (cause) {
        // Once admitted, a missing completion proof must leave the native
        // route owned (including on an exceptional acknowledgement race).
        if (!admitted) {
          abandonToolRequests(owner.id, sendId)
          rootToolBridge.finish(owner.id, sendId)
          trustedToolExecution.delete(key)
          trustedModels.delete(key)
        }
        throw cause
      }
    },
    async deleteFlatConversation(conversationId: string) {
      if (flatDeletionReceipts.has(conversationId)) return { deletedId: conversationId }
      // Trusted reverse Root capability, never the public Desktop request
      // path. Only Root closes Session/terminals and deletes its flat storage.
      const result = await handleRequest({ method: "delete_conversation", conversationId })
      if (!object(result) || result.deletedId !== conversationId)
        throw error("delete_conversation", "Root did not confirm flat deletion")
      flatDeletionReceipts.add(conversationId)
      return { deletedId: conversationId }
    },
    /** Original Workspace Token/Tool Status/Event Dispatcher rows arrive
     * across the private process boundary. Root keeps ONLY its pre-existing
     * Session Row RAM and SDK render transport; it does not interpret content
     * or invent any tool lifecycle here. */
    presentationRender(input: unknown): Promise<void> {
      if (!adapters?.presentation || !publishSessionEvent)
        return Promise.reject(error("presentation_render", "Workspace presentation is not active"))
      if (!object(input) || typeof input.conversationId !== "string"
        || typeof input.sendId !== "string" || typeof input.initial !== "boolean"
        || !isRenderItem(input.row))
        return Promise.reject(error("presentation_render", "Workspace returned invalid original render row"))
      const owner = ownerFor(input.conversationId)
      const row = input.row as ChatRenderItem
      const sendId = input.sendId
      const time = typeof input.timestampMs === "number" && Number.isSafeInteger(input.timestampMs)
        && input.timestampMs >= 0 ? input.timestampMs : Date.now()
      const isText = row.type === "reply" || row.type === "thinking"
      const initial = input.initial
      if (initial && row.id && (isText && row.content.trim().length > 0
        || row.type === "tool" && row.lifecycle?.status === "running"
          && row.name !== "retry" && row.name !== "cancel")) {
        markFirstAiRow(owner.id, sendId, row.id,
          isText ? row.type : "tool", time)
        flushFirstAiRow(owner.id, sendId)
      }
      return render(owner.id, row, initial)
    },
    async listExplorerDirectory(conversationId: string, path: string) {
      const owner = ownerFor(conversationId)
      if (workspaceStore) {
        if (!adapters?.presentation)
          throw error("list_directory", "Chat filesystem owner is unavailable")
        const entries = await adapters.presentation.call("repository.list_directory",
          { conversationId: owner.id, path })
        if (!Array.isArray(entries) || entries.some(item => !object(item)
          || typeof item.name !== "string" || typeof item.path !== "string"
          || !["directory", "file", "symlink", "other"].includes(String(item.type))))
          throw error("list_directory", "Chat returned an invalid File Explorer listing")
        return entries as Array<{ name: string; path: string;
          type: "directory" | "file" | "symlink" | "other" }>
      }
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
      const operation = workspaceStore && request.method === "delete_conversation"
        ? adapters!.deleteWorkspaceConversation!(request.conversationId).then(receipt => {
          if (receipt.selectedId !== null) {
            if (!owners.has(receipt.selectedId))
              throw error("delete_conversation", "Chat selected a missing conversation after deletion")
            selectedId = receipt.selectedId
          } else selectedId = ""
          emit({ type: "catalog", conversations: catalog() })
          return { deletedId: receipt.deletedId, conversations: catalog(), selectedId: selectedId || null }
        })
        : handleRequest(request)
      const task = operation.finally(() => {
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
      views.clear()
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
      for (const pending of pendingToolRequests.values())
        pending.reject(error("tool_result", "Root tool transport is closing"))
      pendingToolRequests.clear()
      try { await rootToolBridge?.close() }
      catch (cause) { failures.push(report(cause)) }
      for (const owner of controls.keys()) interventionQueue.clear(owner)
      const writes = await Promise.allSettled(modelWrites.values())
      for (const write of writes) if (write.status === "rejected")
        failures.push(normalize_error(write.reason, { source: "desktop", operation: "model_active" }))
      const terminalOwners = new Set<string>()
      for (const [runId, candidate] of sends) {
        const owner = candidate.activity.conversationId
        try {
          if ((await dispatcher.nativeCommands(owner, runId)).length) terminalOwners.add(owner)
        } catch (cause) {
          // A broken Workspace presentation RPC must not skip the remaining
          // shutdown owners or leave the private event subscription alive.
          failures.push(normalize_error(cause, {
            source: "chat_workspace", operation: "shutdown_native_commands",
          }))
        }
      }
      for (const id of terminalOwners) {
        try {
          const owner = ownerFor(id)
          const value = await terminalControl(owner, { operation: "terminal_shutdown" }, "close")
          requireRootTerminalStopped(value, "close")
        } catch (cause) { failures.push(report(cause, id)) }
      }
      try { await dispatcher.dispose() }
      catch (cause) {
        failures.push(normalize_error(cause, {
          source: "chat_workspace", operation: "shutdown_presentation",
        }))
      }
      try { await sessionRows.dispose() }
      catch (cause) { failures.push(report(cause)) }
      for (const runtimeId of runtimes.values()) {
        try { await invoke(sessionPlugin, "close_runtime", { runtime_id: runtimeId }) }
        catch (cause) { failures.push(report(cause)) }
      }
      sendFlow.clear()
      try { workspaceStore?.close() }
      catch (cause) { failures.push(normalize_error(cause, { source: "desktop", operation: "workspace_close" })) }
      if (failures.length) throw { ...error("close", "Desktop resources did not close cleanly"), causes: failures }
    },
  }
}
