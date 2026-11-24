/** Physical Chat Workspace Backend. This owner is deliberately instantiated
 * ONLY in the separately spawned workspace_service.mjs process, never in Root.
 * Model catalog and configuration are resolved locally by Chat Workspace;
 * Root only hosts the native Session runtime. */
import { randomUUID } from "node:crypto"
import { HubChannel } from "@hh/message-hub/channel"
import { createTerminalDeltaInbox } from "@hh/desktop-session"
import { createMcpManager } from "@hh/mcp-workspace"
import { createInterventionQueue } from "@hh/chat-client/intervention"
import { existsSync, watch } from "node:fs"
import { realpath, stat, readdir } from "node:fs/promises"
import { Readable } from "node:stream"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { error, object, isRenderItem, isRequest } from "@hh/desktop-protocol"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import toolDocument from "@hh/tool-status/tool_status.json" with { type: "json" }
import tokenDocument from "@hh/parse-token/token.json" with { type: "json" }
import { readWorkspaceRepositoryConfig, openWorkspaceRepositoryStore } from
  "../../../package/chat-workspace/src/backend/repository.public.ts"
import { createHostModels } from "../../../package/chat-workspace/src/backend/model_catalog.public.ts"
import { invokeSessionModel, invokeSessionRuntime } from "@hh/session-runtime-v2"
import * as modelPolicy from "../../../package/chat-workspace/src/backend/legacy_model.public.ts"
import { readWorkspacePermissionOptions } from
  "../../../package/chat-workspace/src/backend/permission_catalog.public.ts"
import { requireWorkspaceStorageReady } from
  "../../../package/chat-workspace/src/backend/storage_ready.public.ts"
import { createFontHttpBackend } from
  "../../../package/chat-workspace/src/backend/fonts.public.ts"
import { isFileLockContention } from "../../../package/native-file-lock/src/client.public.ts"
import { createSessionToolExecutorOwner } from "../../../package/chat-workspace/src/backend/session_tool_executor.public.ts"
import { resolveChatTerminalDirectory } from "./chat-terminal-logs.mjs"
import { resolveChatLocalConfig } from "./chat-local-config.mjs"
import { openChatNavigationState, selectChatInitialConversation } from "./chat-navigation-state.mjs"
import { composeChatNavigationCatalog } from "./chat-navigation-catalog.mjs"
import { startChatMcpPeer } from "./chat-mcp-peer.mjs"
import { createWorkspaceToolPolicyOwner } from "../../../package/chat-workspace/src/backend/tool_dispatch_policy.public.ts"
import { createChatTerminalDeltaPump, runChatTerminalCommand } from
  "../../../package/chat-workspace/src/backend/terminal_native_owner.public.ts"
import { createWorkspacePresentationOwner } from
  "../../../package/chat-workspace/src/backend/presentation.public.ts"
import { queryVendorConversations } from
  "../../../package/chat-workspace/lib/conversation_list/src/vendor_conversations.public.ts"
import { createChatFileChangesOwner } from
  "../../../package/chat-workspace/src/backend/file_changes_owner.public.ts"
import { externalWorkspaceDirectory } from
  "../../../package/chat-workspace/internal/session/src/session.workspace_access.ts"
import { createDisplayProjectionOwner } from
  "../../../package/chat-workspace/src/backend/display_projection.public.ts"
import { toolRowId } from "@hh/tool-presentation-dispatcher"

const fault = (operation, message, data = [], causes = []) => ({
  source: "chat_workspace", operation, type: "validation_error",
  message, data, causes,
})
const asError = (cause, operation) => is_hh_error(cause) ? cause
  : normalize_error(cause, { source: "chat_workspace", operation })
const record = value => value !== null && typeof value === "object" && !Array.isArray(value)
const requiredText = (args, key, operation) => {
  if (typeof args[key] !== "string" || !args[key] || args[key].includes("\0"))
    throw fault(operation, `Invalid ${key}`)
  return args[key]
}
const requiredPath = (args, key, operation) => {
  const path = requiredText(args, key, operation)
  if (!isAbsolute(path)) throw fault(operation, `Expected absolute ${key}`)
  return resolve(path)
}
const identifier = (args, key, operation) => {
  const input = key === "conversationId" && args.conversationId === undefined
    ? { conversationId: args.id } : args
  const value = requiredText(input, key, operation)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value))
    throw fault(operation, `Invalid ${key}`)
  return value
}
const validBase64 = value => typeof value === "string"
  && value.length % 4 === 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
const MAX_FONT_UPLOAD = 8 * 1024 * 1024
const MAX_RECENT_SEND_FINISHES = 2048

/** Workspace owns filesystem notifications for the folders in its own
 * repository selection. All native handles and timers close with the owner. */
function watchReadonlyFolders(conversationId, root, paths, onChange) {
  const watchers = []
  const pending = new Set()
  let timer
  let closed = false
  const notify = directory => {
    if (closed) return
    pending.add(directory)
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      if (!closed) onChange(conversationId, [...pending])
      pending.clear()
    }, 80)
  }
  const targets = new Map()
  const add = (path, recursive) => {
    const key = process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path)
    if (!targets.has(key) || recursive) targets.set(key, { path, recursive })
  }
  const ancestors = path => {
    let current = resolve(path)
    while (dirname(current) !== current) {
      current = dirname(current)
      add(current, false)
    }
  }
  const related = (path, subject) => {
    const left = process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path)
    const right = process.platform === "win32" ? resolve(subject).toLowerCase() : resolve(subject)
    return left === right || left.startsWith(right + sep) || right.startsWith(left + sep)
  }
  add(root, true)
  ancestors(root)
  for (const path of paths) ancestors(path)
  for (const target of targets.values()) {
    try {
      const watcher = watch(target.path, { recursive: target.recursive }, (event, filename) => {
        if (closed) return
        if (event === "rename" && !existsSync(target.path)) {
          watcher.close()
          notify(null)
          return
        }
        const changedPath = filename ? join(target.path, filename.toString()) : null
        if (changedPath && !related(changedPath, root)
          && !paths.some(path => related(changedPath, path))) return
        notify(changedPath ? dirname(changedPath) : null)
      })
      watcher.on("error", () => { watcher.close(); notify(null) })
      watchers.push(watcher)
    } catch (cause) {
      if (cause?.code !== "ENOENT" && cause?.code !== "ENOTDIR") notify(null)
    }
  }
  return () => {
    closed = true
    if (timer) clearTimeout(timer)
    pending.clear()
    for (const watcher of watchers) watcher.close()
  }
}

/** Browser font upload/read lives here. Root's existing random HTTP bearer and
 * origin guard remain authoritative; this handler only executes accepted routes. */
async function fontHttp(fonts, args) {
  if (!["GET", "POST", "DELETE"].includes(args.method) || typeof args.endpoint !== "string"
    || !(args.endpoint === "fonts" || args.endpoint === "font-upload"
      || /^font\/[0-9a-f]{64}$/.test(args.endpoint)))
    throw fault("fonts_http", "Unsupported Workspace font route")
  if (typeof args.url !== "string" || !args.url.startsWith("http://127.0.0.1:"))
    throw fault("fonts_http", "Expected original authenticated Root HTTP URL")
  const url = new URL(args.url)
  if (url.username || url.password || url.hash || !url.pathname.endsWith("/" + args.endpoint))
    throw fault("fonts_http", "Invalid Workspace font URL")
  if (args.bodyBase64 !== undefined && !validBase64(args.bodyBase64))
    throw fault("fonts_http", "Malformed font request bytes")
  if (args.method !== "POST" && args.bodyBase64 !== undefined)
    throw fault("fonts_http", "Unexpected body for read-only font route")
  const bytes = args.bodyBase64 === undefined ? Buffer.alloc(0) : Buffer.from(args.bodyBase64, "base64")
  if (bytes.length > MAX_FONT_UPLOAD)
    throw fault("fonts_http", "Font upload exceeds 8 MiB")
  const request = Readable.from(bytes.length ? [bytes] : [])
  request.method = args.method
  const chunks = []
  const response = {
    status: 200, headers: {},
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
      return this
    },
    end(data) {
      if (data !== undefined) chunks.push(Buffer.from(data))
      return this
    },
  }
  const handled = await fonts.handle(request, response, args.endpoint, url)
  return { handled, status: response.status, headers: response.headers,
    bodyBase64: Buffer.concat(chunks).toString("base64") }
}

/** Creates an actual physical owner, not a facade performing Workspace work
 * inside Root. The caller's reverse transport exposes only trusted Root ports. */
export function createWorkspaceBackendService({ callRoot, sendSession, emit, rootEvents,
  loadLocalConfig = resolveChatLocalConfig }) {
  let workspace
  let navigation
  let dispatcher
  let presentation
  let presentationStart
  let fileChanges
  let fonts
  let models
  let terminalInbox
  let terminalPump
  let terminalExecutable
  let mcpManager
  let choices
  let selectedConversationId = ""
  let initialConversation
  let catalog = []
  let catalogRevision = 0
  let rootPath
  let runtimePath
  let protocols
  let localConfig
  let closing = false
  const leases = new Map()
  const permissionWrites = new Map()
  const readonlyWatchers = new Map()
  const readonlyPrunes = new Map()
  const sendJobs = new Map()
  // These are local ownership fences, not another Session registry.
  const pendingAdmissions = new Map()
  const agentReservations = new Map()
  const nextHandoffs = new Map()
  const deletingConversations = new Set()
  const agentNextSends = new Set()
  const undoJobs = new Set()
  const toolApprovals = new Map()
  const composerSelections = new Map()
  const drafts = createInterventionQueue((conversationId, items) =>
    emit("draft_queue", { conversationId, drafts: items }))
  const terminalFinishRequests = new Set()
  // Root's ordered SSE marker is the only normal Send lease release proof.
  // Markers can overtake the asynchronous HTTP admission acknowledgement.
  const recentSendFinishes = new Set()
  // Root's SSE cursor can replay a tool_request. Each native request identity
  // is executed by Chat once; a lost HTTP result acknowledgement only retries
  // the same original result, never the tool's side effects.
  const toolRequests = new Map()
  const rememberFinished = key => {
    recentSendFinishes.add(key)
    if (recentSendFinishes.size > MAX_RECENT_SEND_FINISHES)
      recentSendFinishes.delete(recentSendFinishes.values().next().value)
  }
  const completeSend = async (entry, rootTerminal = true) => {
    await dispatcher.release(entry.conversationId, entry.sendId)
    if (rootTerminal) rememberFinished(entry.key)
    entry.finish()
    sendJobs.delete(entry.key)
    for (const key of terminalFinishRequests)
      if (key.startsWith(entry.key + "/")) terminalFinishRequests.delete(key)
  }
  const releaseOnTerminal = entry => {
    if (!entry.terminal || entry.releasing
      || (entry.status !== "accepted" && entry.status !== "uncertain")) return
    entry.releasing = true
    const nextFence = !closing && entry.terminal.status === "completed" && !entry.cancelRequested
      ? {} : null
    if (nextFence) nextHandoffs.set(entry.conversationId, nextFence)
    entry.releaseTask = (async () => {
      const identity = { conversationId: entry.conversationId, sendId: entry.sendId }
      // The native_eof frame already stopped the visible elapsed clock and
      // published the original 'Đang chốt phiên' row. The final SQLite seal
      // cannot become a UI *finalized* footer until Chat has drained its
      // remaining text and file-change result rows, exactly as in e07b446.
      // Release the native running activity separately so a stalled tool
      // executor shutdown cannot keep the approximate clock alive.
      emit("activity", { ...identity, status: entry.terminal.status })
      if (entry.terminal.error) emit("workspace_error", entry.terminal.error)
      try {
        await presentation?.finish(identity)
        const row = await presentation?.fileChangesFinish(identity)
        if (row) emit("presentation.render", { ...identity, row, initial: true })
      } catch (cause) {
        emit("workspace_error", asError(cause, "presentation_finish"))
      }
      // The SQLite receipt was already validated by Root, but only now is
      // the Chat-owned final display prefix complete. Updating the SAME
      // duration ID after it keeps the footer beneath tools/file changes.
      if (entry.terminal.throughPosition) emit("send_persisted", {
        ...identity, throughPosition: entry.terminal.throughPosition })
      await completeSend(entry)
      if (!closing && entry.terminal.status === "completed" && !entry.cancelRequested) {
        // Claim the next draft before any unrelated title I/O. If there is
        // none, release the handoff fence immediately.
        const next = drafts.prepareNextSend(entry.conversationId, entry.sendId)
        if (!next && nextHandoffs.get(entry.conversationId) === nextFence)
          nextHandoffs.delete(entry.conversationId)
        // e07b446 named a fresh conversation from its first successful user
        // Send. The split Root/Chat implementation lost that transition:
        // Root owns durable flat titles; Chat knows the actual Send text and
        // broadcasts its navigation projection. CAS protects manual renames
        // during streaming and late completions from another Send.
        if (entry.terminal.throughPosition && entry.titleCandidate) {
          try {
            const updated = await callRoot("root.conversation.title", {
              conversationId: entry.conversationId, title: entry.titleCandidate,
              ifTitle: "Cuộc trò chuyện mới",
            })
            const link = workspace.get(entry.conversationId)
            if (!record(updated) || updated.id !== entry.conversationId
              || typeof updated.title !== "string" || !updated.title || !link)
              throw fault("automatic_title", "Root returned invalid confirmed conversation title")
            const previous = catalog.find(item => item.id === entry.conversationId)
            if (previous?.title !== updated.title) {
              rememberConversation(updated, link)
              publishWorkspaceCatalog()
            }
          } catch (cause) {
            emit("workspace_error", asError(cause, "automatic_title"))
          }
        }
        const remaining = new Set(drafts.list(entry.conversationId).map(draft => draft.id))
        for (const key of agentNextSends)
          if (key.startsWith(entry.conversationId + "\0")
            && !remaining.has(key.slice(entry.conversationId.length + 1))) agentNextSends.delete(key)
        if (next) {
          const originKey = entry.conversationId + "\0" + next.id
          try {
            const snapshot = composerSelections.get(entry.conversationId)
            if (agentNextSends.has(originKey) && !snapshot)
              throw fault("SendMessage", "Existing target conversation has no Composer selection snapshot; open it first")
            const items = snapshot ?? entry.selection
            const admitted = await executorSend({ request: { method: "send",
              input: { type: "send", id: next.id, text: next.text, conversationId: next.conversationId, items } } },
            undefined, nextFence)
            if (admitted.accepted) {
              drafts.finishNextSend(next.conversationId, next.id)
              agentNextSends.delete(originKey)
            }
            else drafts.failNextSend(next.conversationId, next.id)
          } catch (cause) {
            // Lost admission ACK is not rejection. A live uncertain Send
            // must not be put back into the editable queue a second time.
            if (!sendJobs.has(JSON.stringify([next.conversationId, next.id])))
              drafts.failNextSend(next.conversationId, next.id)
            emit("workspace_error", asError(cause, "next_send"))
          }
        }
      }
    })().catch(cause => emit("workspace_error", asError(cause, "executor_release"))).finally(() => {
      if (nextHandoffs.get(entry.conversationId) === nextFence)
        nextHandoffs.delete(entry.conversationId)
    })
  }
  const closeApprovals = (matches) => {
    for (const item of toolApprovals.values()) {
      if (!matches(item)) continue
      finishApproval(item, false)
    }
  }
  const onSendFinished = terminal => {
    const entry = sendJobs.get(JSON.stringify([terminal.conversationId, terminal.sendId]))
    if (!entry) return
    entry.terminal = terminal
    entry.rootFinished = true
    closeApprovals(item => item.conversationId === terminal.conversationId && item.sendId === terminal.sendId)
    releaseOnTerminal(entry)
  }
  const approvalView = ({ action, requestId, conversationId, sendId, toolCallId, path, reason, commands }) => {
    const base = { requestId, conversationId, sendId, toolCallId }
    return action === "workspace_access" ? { ...base, path, ...(reason ? { reason } : {}) }
      : { ...base, commands }
  }
  const finishApproval = (item, allow) => {
    if (toolApprovals.get(item.requestId) !== item) return false
    toolApprovals.delete(item.requestId)
    item.signal.removeEventListener("abort", item.abort)
    item.resolve(allow ? item.action === "workspace_access" ? item.path : true : false)
    if (item.displayed) emit(item.action + "_resolved",
      { conversationId: item.conversationId, requestId: item.requestId })
    return true
  }
  const approveTool = request => {
    const { action, requestId, conversationId, sendId, path, signal } = request
    const send = sendJobs.get(JSON.stringify([conversationId, sendId]))
    if (!send || send.rootFinished || send.cancelRequested || signal.aborted
      || !presentationStart || closing) return Promise.resolve(false)
    const existing = toolApprovals.get(requestId)
    if (existing) return existing.answer
    let resolveApproval
    const answer = new Promise(resolve => { resolveApproval = resolve })
    const item = { ...request, answer, resolve: resolveApproval, displayed: false,
      abort: () => finishApproval(item, false) }
    toolApprovals.set(requestId, item)
    signal.addEventListener("abort", item.abort, { once: true })
    void (async () => {
      if (action === "workspace_access") {
        const decision = await service.handle("permission.workspace_decision", { conversationId, sendId, path })
        if (toolApprovals.get(requestId) !== item) return
        if (decision.action === "deny") { finishApproval(item, false); return }
        item.path = decision.path
        if (decision.action === "grant") { finishApproval(item, true); return }
      }
      item.displayed = true
      emit(action + "_requested", { approval: approvalView(item) })
    })().catch(cause => {
      finishApproval(item, false)
      emit("workspace_error", asError(cause, "tool_approval"))
    })
    return answer
  }
  const pendingApprovals = action => [...toolApprovals.values()]
    .filter(item => item.action === action && item.displayed).map(approvalView)
  const onToolRequest = frame => {
    const { requestId, conversationId, sendId, operation, args } = frame
    if (!sendJobs.has(JSON.stringify([conversationId, sendId]))) return
    const fingerprint = JSON.stringify(frame)
    const previous = toolRequests.get(requestId)
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw fault("tool_request", "Replayed tool request changed its payload")
      return
    }
    if (toolRequests.size >= 2048)
      throw fault("tool_request", "Too many unresolved native tool requests")
    if (!record(args) || !record(args.packet) || typeof args.packet.id !== "string")
      throw fault("tool_request", "Invalid original native tool packet")
    const job = { fingerprint }
    toolRequests.set(requestId, job)
    void (async () => {
      let packet
      try {
        if (!dispatcher || !sendJobs.has(JSON.stringify([conversationId, sendId])))
          throw fault("tool_request", "No Chat executor lease for the pending Root Send")
        if (operation === "executor.tool_finish")
          packet = await dispatcher.toolFinish(conversationId, sendId, args.packet)
        else
          packet = await dispatcher.toolDispatch(conversationId, sendId, {
            turnId: args.turnId, toolIndex: args.toolIndex, toolCallId: args.toolCallId,
          }, args.packet)
      } catch (cause) {
        packet = { version: 1, id: args.packet.id, operation: "failed",
          events: [], value: null, error: asError(cause, "tool_request") }
      }
      const submission = { requestId, conversationId, sendId, operation, packet,
        ...(operation === "executor.tool_dispatch" ? {
          turnId: args.turnId, toolIndex: args.toolIndex, toolCallId: args.toolCallId,
        } : {}),
      }
      // An ambiguous POST failure is not proof of rejection. Retry this exact
      // immutable result until Root ACKs or the owning Send/Chat closes.
      while (!closing && sendJobs.has(JSON.stringify([conversationId, sendId]))) {
        try {
          if (await callRoot("root.tool.result", submission) !== true)
            throw fault("tool_result", "Root did not acknowledge the native result")
          break
        } catch (cause) {
          if (closing) {
            emit("workspace_error", asError(cause, "tool_result"))
            break
          }
          await new Promise(resolve => setTimeout(resolve, 250))
        }
      }
      toolRequests.delete(requestId)
    })().catch(cause => {
      toolRequests.delete(requestId)
      emit("workspace_error", asError(cause, "tool_request"))
    })
  }
  // Chat Workspace, not Root, chooses and links conversations to repositories.
  // Root supplies only flat conversation identity/storage capabilities.
  const createLinkedConversation = async (repositoryPath, conversationId = "new", extensionId) => {
    const flat = await callRoot("root.conversation.create", { conversationId })
    if (!record(flat) || typeof flat.id !== "string" || !flat.id
      || conversationId !== "new" && flat.id !== conversationId
      || typeof flat.title !== "string")
      throw fault("conversation_create", "Root returned invalid flat conversation identity")
    try {
      const link = await workspace.link(flat.id, repositoryPath, extensionId)
      rememberConversation(flat, link)
      return { flat, link }
    } catch (cause) {
      try { await callRoot("root.conversation.delete", { conversationId: flat.id }) }
      catch (cleanup) {
        throw { ...fault("conversation_create", "Cannot roll back the newly created conversation"),
          causes: [asError(cause, "link"), asError(cleanup, "delete")] }
      }
      throw cause
    }
  }
  const ensureReady = operation => {
    if (!workspace || closing) throw fault(operation, "Workspace Backend is not ready")
  }
  const snapshot = () => ({ dbPath: workspace.dbPath, links: workspace.list() })
  const navigationCatalog = async () => {
    const revision = catalogRevision
    const rows = composeChatNavigationCatalog(await callRoot("root.conversation.list", {}), workspace.list())
    if (revision === catalogRevision) catalog = rows
    return catalog
  }
  const rememberConversation = (flat, link) => {
    const [row] = composeChatNavigationCatalog([flat], [link])
    const prior = catalog.findIndex(item => item.id === row.id)
    catalog = prior === -1 ? [...catalog, row] : catalog.map(item => item.id === row.id ? row : item)
    catalogRevision++
  }
  const publishWorkspaceCatalog = () => emit("workspace_catalog", {
    conversations: catalog, collapsedRepositories: navigation.snapshot().collapsedRepositories,
  })
  const agentFailure = (operation, message, data = [], type = "state_error") => ({
    source: "chat_workspace", operation, type, message, data, causes: [],
  })
  const activeJob = conversationId => [...sendJobs.values()]
    .find(job => job.conversationId === conversationId)
  const agentSource = (scope, operation) => {
    const source = workspace?.get(scope.conversationId)
    const job = sendJobs.get(JSON.stringify([scope.conversationId, scope.sendId]))
    if (closing || scope.signal.aborted || !source || deletingConversations.has(scope.conversationId)
      || !job || !["handoff", "accepted", "uncertain"].includes(job.status)
      || job.rootFinished || job.cancelRequested)
      throw agentFailure(operation, "Sending Session no longer owns this tool call")
    return { source, job }
  }
  const listAgentConversations = async scope => {
    const operation = "ListConversations"
    agentSource(scope, operation)
    const rows = await navigationCatalog()
    const { source } = agentSource(scope, operation)
    if (!rows.some(row => row.id === scope.conversationId))
      throw agentFailure(operation, "Root catalog omitted the calling conversation", [], "protocol_error")
    return { currentConversationId: scope.conversationId,
      conversations: rows.flatMap(row => {
        const target = workspace.get(row.id)
        if (!target || deletingConversations.has(row.id)
          || relative(source.repositoryPath, target.repositoryPath) !== "") return []
        const job = activeJob(row.id)
        return [{ id: row.id, title: row.title,
          status: (job ? !job.rootFinished : pendingAdmissions.has(row.id)) ? "active" : "idle" }]
      }) }
  }
  const submitAgentDraft = async (conversationId, inputId, job) => {
    const confirmation = drafts.beginConfirm(conversationId, inputId, job.sendId)
    if (confirmation.alreadySubmitting)
      throw agentFailure("SendMessage", "Agent input already awaits a native receipt")
    try {
      const ack = await callRoot("root.session.input", { conversationId, sendId: job.sendId,
        inputId, text: confirmation.draft.text })
      if (!record(ack) || ack.input_id !== inputId || !["queued", "duplicate"].includes(ack.status)
        || !Number.isSafeInteger(ack.queue_depth) || ack.queue_depth < 0 || ack.queue_depth > 128)
        throw agentFailure("SendMessage", "Native Session did not confirm the original agent input",
          [{ conversationId, sendId: job.sendId, inputId }], "protocol_error")
    } catch (cause) {
      // Do not retry or promote an ambiguously submitted draft to a new Send.
      if (cause?.source === "root" && cause?.operation === "session_input"
        && ["validation_error", "not_found"].includes(cause.type)
        || cause?.source === "sessions_v2" && cause?.operation === "enqueue_user_message"
          && ["validation_error", "state_error", "capacity_error"].includes(cause.type))
        drafts.confirmFailed(conversationId, inputId, job.sendId)
      throw cause
    }
  }
  const sendAgentMessage = async (scope, message) => {
    const operation = "SendMessage"
    const invalid = text => agentFailure(operation, text, [], "validation_error")
    const { source, job: sender } = agentSource(scope, operation)
    if (!/^tool-send-[0-9a-f]{64}$/.test(message.id))
      throw invalid("Invalid trusted agent input identity")
    if (typeof message.text !== "string" || !message.text.trim() || message.text.includes("\0")
      || Buffer.byteLength(message.text, "utf8") > 65536)
      throw invalid("Message must be nonempty text of at most 65536 UTF-8 bytes without NUL")
    const text = `id hội thoại: ${scope.conversationId}\nrole: agent\n\n${message.text}`
    if (Buffer.byteLength(text, "utf8") > 65536)
      throw invalid("Message including its automatic agent source must fit 65536 UTF-8 bytes")
    if (typeof message.conversationId !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(message.conversationId))
      throw invalid("Target ID must contain 1..100 letters, digits, underscores or hyphens and start with a letter or digit")
    let conversationId = message.conversationId
    const receipt = delivery => ({ accepted: true, inputId: message.id, conversationId, delivery })
    const checkTarget = () => {
      agentSource(scope, operation)
      if (deletingConversations.has(conversationId) || undoJobs.has(conversationId))
        throw agentFailure(operation, "Target conversation is being deleted or undone")
      const target = workspace.get(conversationId)
      if (target && relative(source.repositoryPath, target.repositoryPath) !== "")
        throw agentFailure(operation, "Target conversation must belong to the same repository")
      return target
    }
    let target = conversationId === "new" ? undefined : checkTarget()
    // "new" is a creation instruction, never an existing target alias.
    if (conversationId !== "new" && target) {
      const pending = pendingAdmissions.get(conversationId)
      const running = activeJob(conversationId)
      // A self-directed canonical tool request itself proves that Root has
      // entered the Send, even if its HTTP admission is still in flight.
      if (pending && running !== sender && (!running || running.status !== "accepted")) {
        const admitted = await pending.admission
        if (admitted?.accepted !== true)
          throw agentFailure(operation, "Target Send was not admitted")
        target = checkTarget()
        if (!target) throw agentFailure(operation, "Target conversation was deleted")
      }
      const job = activeJob(conversationId)
      if (job) {
        if (job.cancelRequested || job.rootFinished && job.terminal?.status !== "completed")
          throw agentFailure(operation, "Target Send is cancelled or failed")
        const originKey = conversationId + "\0" + message.id
        agentNextSends.add(originKey)
        try { drafts.add({ id: message.id, conversationId, text }, conversationId, job.sendId) }
        catch (cause) { agentNextSends.delete(originKey); throw cause }
        // The terminal event owns the next-send handoff; no status polling.
        if (job.rootFinished || job.releasing) return receipt("next_send")
        await submitAgentDraft(conversationId, message.id, job)
        agentNextSends.delete(originKey)
        return receipt("intervention")
      }
    }
    if (agentReservations.has(conversationId) || nextHandoffs.has(conversationId)
      || pendingAdmissions.has(conversationId))
      throw agentFailure(operation, "Target conversation already owns a Send admission")
    const reservation = { scope }
    let reservedId = conversationId === "new" ? Symbol("agent-new") : conversationId
    agentReservations.set(reservedId, reservation)
    try {
      let createdSelection
      if (conversationId === "new" || !target) {
        // Inherit the actual running sender model, not its mutable UI/disk
        // preference, and never copy its repository permission grants.
        if (!sender.modelSelection)
          throw agentFailure(operation, "Sending Session has no model selection")
        const created = await createLinkedConversation(source.repositoryPath, conversationId)
        conversationId = created.flat.id
        if (reservedId !== conversationId) {
          agentReservations.delete(reservedId)
          reservedId = conversationId
          if (agentReservations.has(reservedId))
            throw agentFailure(operation, "Generated conversation already has an admission")
          agentReservations.set(reservedId, reservation)
        }
        target = checkTarget()
        if (!target) throw agentFailure(operation, "New conversation has no repository link")
        createdSelection = structuredClone(sender.modelSelection)
        await models.saveModel({ id: conversationId, directory: target.modelDirectory }, createdSelection)
        if (!composerSelections.has(conversationId)) composerSelections.set(conversationId, createdSelection)
        publishWorkspaceCatalog()
      }
      checkTarget()
      const items = createdSelection ?? composerSelections.get(conversationId)
      if (!items)
        throw agentFailure(operation, "Existing target conversation has no Composer selection snapshot; open it first")
      const admitted = await executorSend({ request: { method: "send", input: {
        type: "send", id: message.id, conversationId, text, items: structuredClone(items),
      } } }, reservation)
      if (admitted?.accepted !== true)
        throw agentFailure(operation, "Normal user Send was not admitted")
      return receipt("send")
    } finally {
      if (agentReservations.get(reservedId) === reservation) agentReservations.delete(reservedId)
    }
  }
  const modelSnapshot = async () => {
    const current = models.bootstrapCatalog()
    const cached = await models.cachedModelPlugin.invoke("list_models",
      { runtime_config_path: runtimePath })
    if (!record(cached) || cached.error !== null || !Array.isArray(cached.value))
      throw fault("model_snapshot", "Existing Session model cache returned an invalid Result",
        [], record(cached) && is_hh_error(cached.error) ? [cached.error] : [])
    return { ...current, models: models.models,
      staticModels: cached.value,
      extensionModels: models.extensionModels.entries() }
  }
  const close = async () => {
    if (closing) return
    if (sendJobs.size || pendingAdmissions.size || agentReservations.size || nextHandoffs.size
      || deletingConversations.size)
      throw fault("workspace_close", "Root must finish active Sends before closing Chat Workspace",
        [{ activeSends: sendJobs.size }])
    closing = true
    const failures = []
    const cleanup = async (operation, action) => {
      try { await action() }
      catch (cause) { failures.push(asError(cause, operation)) }
    }
    await cleanup("navigation_close", () => navigation?.drain())
    for (const stop of readonlyWatchers.values()) stop.close()
    readonlyWatchers.clear()
    await cleanup("dispatcher_close", async () => { await dispatcher?.close(); dispatcher = undefined })
    await cleanup("terminal_pump_close", async () => { await terminalPump?.close(); terminalPump = undefined })
    await cleanup("mcp_close", async () => { await mcpManager?.close(); mcpManager = undefined })
    await cleanup("terminal_inbox_close", async () => { await terminalInbox?.close(); terminalInbox = undefined })
    await cleanup("presentation_close", async () => { await presentation?.close(); presentation = undefined })
    fileChanges = undefined
    for (const [id, lease] of leases) {
      await cleanup("lease_close", () => lease.close())
      leases.delete(id)
    }
    await cleanup("fonts_close", async () => { await fonts?.close(); fonts = undefined })
    await cleanup("workspace_close", () => workspace?.close())
    workspace = undefined
    models = undefined
    if (failures.length) throw {
      source: "chat_workspace", operation: "workspace_close",
      type: "dependency_error", message: "Workspace child cleanup failed",
      data: [], causes: failures,
    }
  }
  const bootstrap = async args => {
    if (workspace || closing) throw fault("workspace_bootstrap", "Workspace Backend already opened or closed")
    if (!record(args) || Object.keys(args).some(key => key !== "initialConversationId"))
      throw fault("workspace_bootstrap", "Root cannot provide Chat-local paths or configuration")
    const local = await loadLocalConfig()
    if (!record(local) || typeof local.appRoot !== "string"
      || typeof local.workspaceRoot !== "string" || typeof local.runtimePath !== "string"
      || typeof local.nativeExecutable !== "string" || typeof local.protocolPath !== "string"
      || !record(local.protocols) || typeof local.workspaceConfigPath !== "string"
      || typeof local.mcpConfigPath !== "string")
      throw fault("workspace_bootstrap", "Chat-local installation configuration is invalid")
    localConfig = local
    rootPath = local.appRoot
    runtimePath = local.runtimePath
    protocols = local.protocols
    const workspaceRoot = local.workspaceRoot
    const workspaceDbPath = join(workspaceRoot, "workspace.sqlite")
    await requireWorkspaceStorageReady(workspaceDbPath, true)
    navigation = await openChatNavigationState(workspaceRoot)
    const store = await openWorkspaceRepositoryStore({
      workspaceRoot, nativeExecutable: local.nativeExecutable,
    })
    try {
      workspace = store
      const initialRepositoryPath = local.initialRepositoryPath
      const initialConversationId = args.initialConversationId === undefined
        ? local.initialConversationId
        : args.initialConversationId === "auto" || args.initialConversationId === "new"
          ? args.initialConversationId
          : identifier(args, "initialConversationId", "workspace_bootstrap")
      if (typeof initialConversationId !== "string"
        || !/^(auto|new|[A-Za-z0-9][A-Za-z0-9_-]{0,159})$/.test(initialConversationId))
        throw fault("workspace_bootstrap", "Invalid initial conversation identity")
      const links = store.list()
      const recentId = navigation.snapshot().recentConversationId
      selectedConversationId = selectChatInitialConversation(links,
        initialConversationId, initialRepositoryPath, recentId) ?? ""
      const accessOptions = await readWorkspacePermissionOptions(runtimePath, { error, object })
      const modelState = await createHostModels({ runtimePath }, {
        invoke: (name, input) => invokeSessionModel(name, input),
      }, protocols, event => {
        if (event.type !== "model_catalog") return
        // Existing Root only consumes the last confirmed Workspace catalog
        // snapshot. Its emission is advisory; the request result is authoritative.
        void modelSnapshot().then(value => emit("model_catalog", value),
          cause => emit("workspace_error", asError(cause, "model_catalog_event")))
      },
      { error, object, normalizeError: normalize_error }, store, modelPolicy)
      // Fonts are Chat-owned files too; never open Root databaseRoot locally.
      const fontOwner = createFontHttpBackend(workspaceRoot, {
        request: request => request.method === "bootstrap" ? { uiPreferences: navigation.preferences() }
          : navigation.setPreferences(request.preferences),
      })
      models = modelState
      choices = accessOptions
      fonts = fontOwner
      fileChanges = createChatFileChangesOwner({
        link: id => workspace.get(id),
        executable: local.nativeExecutable,
        update: input => {
          emit("presentation.render", { conversationId: input.conversationId,
            sendId: input.sendId, row: input.row, initial: false })
          if (input.phase === "result") emit("file_undo_result", {
            conversationId: input.conversationId, sendId: input.sendId, result: input.result })
          if (input.phase === "confirmed") emit("file_undo_finished", {
            conversationId: input.conversationId, sendId: input.sendId })
        },
        report: (cause, conversationId) => emit("workspace_error",
          { ...asError(cause, "file_changes"), data: [{ conversationId }] }),
      })
      presentation = createWorkspacePresentationOwner({
        toolDocument,
        tokenDocument,
        display: createDisplayProjectionOwner({
          createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
        }),
        protocolRegistryPath: local.protocolPath,
        callRoot, emit, fileChanges, onSendFinished, onToolRequest, rootEvents,
        onInputIncluded: ({ conversationId, sendId, inputId, turnId }) => {
          if (!sendJobs.has(JSON.stringify([conversationId, sendId]))) return
          const draft = drafts.forProof(conversationId, inputId, sendId)
          if (!draft) return
          drafts.accepted(conversationId, inputId, sendId)
          agentNextSends.delete(conversationId + "\0" + inputId)
          emit("draft_confirmed", { conversationId, draft: { id: draft.id, text: draft.text, conversationId },
            ...(draft.confirmRequestId ? { inclusion: { confirmRequestId: draft.confirmRequestId,
              sendId, nativeTurnId: turnId } } : {}) })
        },
        ownsSend: (conversationId, sendId) => sendJobs.has(JSON.stringify([conversationId, sendId])),
        onStreamFailure: () => {
          presentationStart = undefined
          closeApprovals(() => true)
        },
      })
      return { ...snapshot(), selectedId: selectedConversationId,
        conversations: [],
        collapsedRepositories: navigation.snapshot().collapsedRepositories,
        accessOptions, model: await modelSnapshot() }
    } catch (cause) {
      await presentation?.close()
      presentation = undefined
      workspace = undefined
      models = undefined
      fonts = undefined
      store.close()
      throw cause
    }
  }
  const repo = async (op, args) => {
    const operation = "repository." + op
    const id = () => identifier(args, "conversationId", operation)
    const opts = () => Array.isArray(args.choices) ? args.choices : choices
    // A Send holds repo.json exclusively in the Dispatcher process. Read
    // using that process's existing native handle rather than attempting
    // another CreateFileW acquisition from this Workspace service.
    const lockedRead = async (name, read) => {
      if (dispatcher) {
        const held = await dispatcher.readRepository(name, id())
        if (held.active) return held.value
      }
      try { return await read() }
      catch (cause) {
        // The Send may acquire its lease after our first active check.
        if (!dispatcher || !isFileLockContention(cause)) throw cause
        const held = await dispatcher.readRepository(name, id())
        if (held.active) return held.value
        throw cause
      }
    }
    switch (op) {
      case "snapshot": return workspace.list()
      case "list": return workspace.list()
      case "get": return workspace.get(id())
      case "readActiveModel": return workspace.readActiveModel(id())
      case "writeActiveModel": return workspace.writeActiveModel(id(), args.selection)
      case "readAccess": return lockedRead(op, () => workspace.readAccess(id(), opts()))
      case "saveAccess": return workspace.saveAccess(id(), args.choice)
      case "readFilesystemMode": return lockedRead(op, () => workspace.readFilesystemMode(id()))
      case "saveFilesystemMode": return workspace.saveFilesystemMode(id(), args.mode)
      case "readHostLoopback": return lockedRead(op, () => workspace.readHostLoopback(id()))
      case "saveHostLoopback": return workspace.saveHostLoopback(id(), args.enabled)
      case "readReadOnlyFolders": return lockedRead(op, () => workspace.readReadOnlyFolders(id()))
      case "saveReadOnlyFolders": return workspace.saveReadOnlyFolders(id(), args.folders)
      case "inspectReadOnlyFolders": return lockedRead(op, () => workspace.inspectReadOnlyFolders(id()))
      case "pruneReadOnlyFolders": return workspace.pruneReadOnlyFolders(id())
      case "saveSendPermissions": return workspace.saveSendPermissions(id(), args.selection)
      case "setPermission": return workspace.setPermission(id(), args.field, args.value, opts())
      case "acquireAccess": {
        const lease = await workspace.acquireAccess(id(), args.choice, args.expectedHostLoopback)
        const leaseId = randomUUID()
        leases.set(leaseId, lease)
        return { leaseId, network_access: lease.network_access, host_loopback: lease.host_loopback }
      }
      case "releaseAccess": {
        const leaseId = requiredText(args, "leaseId", operation)
        const lease = leases.get(leaseId)
        if (!lease) throw fault(operation, "Unknown native repository access lease")
        await lease.close()
        leases.delete(leaseId)
        return true
      }
      default: throw fault(operation, "Unsupported Workspace repository operation")
    }
  }
  const model = async (op, args) => {
    const operation = "model." + op
    const ownedModel = () => {
      if (!record(args.owner) || Object.keys(args.owner).some(key => key !== "id"))
        throw fault(operation, "Model owner must be a Chat-linked conversation ID, not a Root path")
      const id = identifier(args.owner, "id", operation)
      const link = workspace.get(id)
      if (!link) throw fault(operation, "No Chat-local model owner for conversation",
        [{ conversationId: id }])
      return { id, directory: link.modelDirectory,
        ...(link.chat_vendor ? { chat_vendor: link.chat_vendor } : {}) }
    }
    const withSnapshot = async action => {
      const result = await action()
      return { result, snapshot: await modelSnapshot() }
    }
    switch (op) {
      case "snapshot": return modelSnapshot()
      case "bootstrap": return models.bootstrapCatalog(args.knownToken)
      case "reload": return withSnapshot(() => models.reloadModels(args.refreshStatic === true))
      case "open": return models.openModel(ownedModel())
      case "save": return models.saveModel(ownedModel(), args.selection)
      case "validate": return models.validateModel(ownedModel(), args.selection)
      case "owns": return models.extensionModels.owns(args.modelId)
      case "ownedGet": return models.extensionModels.get(args.modelId)
      case "cachedInvoke": return models.cachedModelPlugin.invoke(args.name, args.input)
      default: throw fault(operation, "Unsupported Workspace model operation")
    }
  }
  /** A Root Send is an admission request only. A matching terminal marker on
   * the existing Root event stream proves native closure and DB handoff. */
  const executorSend = async (args, agentReservation, nextFence) => {
    const operation = "executor.send"
    const request = args.request
    if (!record(request) || request.method !== "send" || !record(request.input))
      throw fault(operation, "Expected an original Desktop Send request")
    const conversationId = identifier(request.input, "conversationId", operation)
    const sendId = requiredText(request.input, "id", operation)
    if (sendId.length > 160 || /[\u0000-\u001f\u007f]/.test(sendId))
      throw fault(operation, "Invalid Send identity")
    const link = workspace.get(conversationId)
    if (!link)
      throw fault(operation, "Send has no Chat Workspace repository link",
        [{ conversationId, sendId }])
    if (!dispatcher?.prepare || !dispatcher?.release)
      throw fault(operation, "Chat Workspace executor is unavailable")
    const key = JSON.stringify([conversationId, sendId])
    if (recentSendFinishes.has(key))
      throw fault(operation, "Send was already completed by Root",
        [{ conversationId, sendId }])
    const fingerprint = JSON.stringify(request)
    const currentAdmission = () => {
      const existing = sendJobs.get(key)
      if (!existing) return null
      if (existing.fingerprint !== fingerprint)
        throw fault(operation, "Send ID was reused with another payload",
          [{ conversationId, sendId }])
      return existing
    }
    const alreadyStarted = currentAdmission()
    if (alreadyStarted) return alreadyStarted.admission
    const pending = pendingAdmissions.get(conversationId)
    if (pending) {
      if (pending.key !== key || pending.fingerprint !== fingerprint)
        throw fault(operation, "Conversation already owns a pending Send admission")
      return pending.admission
    }
    if (closing || deletingConversations.has(conversationId)
      || agentReservations.has(conversationId) && agentReservations.get(conversationId) !== agentReservation
        && !(nextFence && nextHandoffs.get(conversationId) === nextFence)
      || nextHandoffs.has(conversationId) && nextHandoffs.get(conversationId) !== nextFence
      || [...sendJobs.values()].some(job => job.conversationId === conversationId))
      throw fault(operation, "Conversation already has an active owner or is unavailable")
    const reservation = { key, fingerprint, admission: null }
    pendingAdmissions.set(conversationId, reservation)
    const previousComposer = composerSelections.get(conversationId)
    reservation.admission = (async () => {
    // An earlier Composer permission write must commit under its native
    // file lock before this Send acquires its long-lived executor lease.
    // Do this BEFORE inserting sendJobs: writes themselves fence active
    // Send completion, so reversing that order deadlocks both operations.
    for (;;) {
      const pendingPermission = permissionWrites.get(conversationId)
      if (!pendingPermission) break
      await pendingPermission
      if (permissionWrites.get(conversationId) === pendingPermission) break
    }
    if (closing || deletingConversations.has(conversationId) || workspace.get(conversationId)?.repositoryFile !== link.repositoryFile)
      throw fault(operation, "Conversation was deleted or closed before Send admission")
    if (agentReservation) agentSource(agentReservation.scope, "SendMessage")
    if (undoJobs.has(conversationId)) throw fault(operation, "Conversation has an active Undo")
    const racedAdmission = currentAdmission()
    if (racedAdmission) return racedAdmission.admission
    let finish
    const finished = new Promise(resolve => { finish = resolve })
    const entry = { key, conversationId, sendId, fingerprint, finished, finish,
      titleCandidate: typeof request.input.text === "string"
        ? request.input.text.trim().slice(0, 100) : "",
      admission: null, rootFinished: false, selection: structuredClone(request.input.items),
      status: "preparing", releasing: false }
    sendJobs.set(key, entry)
    entry.admission = (async () => {
      let prepared = false
      let handedToRoot = false
      try {
        const terminalDirectory = await resolveChatTerminalDirectory(
          workspace.workspaceRoot, conversationId, link)
        // Chat owns selection, extension definitions and reasoning. Resolve the
        // selected static Session config here, before Root admits this Send.
        const owner = { id: conversationId, directory: terminalDirectory,
          ...(link.chat_vendor ? { chat_vendor: link.chat_vendor } : {}) }
        const items = record(request.input.items) ? request.input.items : {}
        const selection = models.validateModel(owner, { model_id: items.model_id,
          ...(typeof items.reasoning_effort === "string"
            ? { reasoning_effort: items.reasoning_effort } : {}) })
        entry.modelSelection = structuredClone(selection)
        const available = models.modelsFor(owner).filter(item => item.model_id === selection.model_id)
        if (available.length !== 1 || typeof available[0].provider !== "string")
          throw fault(operation, "Chat model catalog has no unique selected provider",
            [{ conversationId, modelId: selection.model_id }])
        const extension = models.extensionModels.get(selection.model_id)
        if (models.extensionModels.owns(selection.model_id) && !extension)
          throw fault(operation, "Selected extension model is no longer registered",
            [{ conversationId, modelId: selection.model_id }])
        const mapped = await invokeSessionRuntime("map_static_config", {
          workspace_path: link.repositoryPath,
          runtime_config_path: runtimePath,
          model_id: selection.model_id,
          ...(extension ? { model_override: { ...extension,
            compaction_prompt_path: join(rootPath, "COMPACTION.md") } } : {}),
        })
        if (!record(mapped) || !Object.hasOwn(mapped, "error") || !Object.hasOwn(mapped, "value"))
          throw fault(operation, "Session runtime returned an invalid model Result")
        if (mapped.error !== null) throw mapped.error
        if (!record(mapped.value) || !record(mapped.value.model)
          || mapped.value.model.id !== selection.model_id
          || typeof mapped.value.model.protocol_id !== "string"
          || !record(mapped.value.protocol) || !record(mapped.value.tools)
          || !record(mapped.value.conversation) || !record(mapped.value.context)
          || !record(mapped.value.runtime))
          throw fault(operation, "Session runtime returned an invalid static config")
        const protocol = record(protocols?.protocols)
          ? protocols.protocols[mapped.value.model.protocol_id] : undefined
        if (!record(protocol) || typeof protocol.transport_provider !== "string"
          || !record(protocol.request) || typeof protocol.request.endpoint !== "string"
          || protocol.transport_provider !== available[0].provider)
          throw fault(operation, "Selected model has no matching protocol profile",
            [{ conversationId, modelId: selection.model_id }])
        // Chat resolves model/Protocol DSL locally but must NOT export its
        // physical filesystem paths to a possibly remote Root process.
        // Root supplies its own verified protocol registry and runtime policy.
        const staticConfig = { ...mapped.value, model: { ...mapped.value.model },
          protocol: { ...mapped.value.protocol }, runtime: { ...mapped.value.runtime } }
        delete staticConfig.protocol.registry_path
        delete staticConfig.runtime.runtime_path
        delete staticConfig.model.reasoning_effort
        if (selection.reasoning_effort !== undefined)
          staticConfig.model.reasoning_effort = selection.reasoning_effort
        const preparedModel = { staticConfig, provider: available[0].provider,
          profile: { vendor: protocol.transport_provider, endpoint: protocol.request.endpoint } }
        await dispatcher.prepare(conversationId, sendId, terminalDirectory)
        prepared = true
        await models.saveModel(owner, selection)
        if (!presentation) throw fault(operation, "Chat Session presentation is unavailable")
        if (rootEvents) {
          presentationStart ??= presentation.start({}).catch(cause => {
            presentationStart = undefined
            throw cause
          })
          await presentationStart
        }
        // Chat owns provider parsing and Session presentation initialization.
        // Begin BEFORE asking Root to run the native Send, so its first SSE
        // frame cannot race an uninitialized Token DSL accumulator.
        if (agentReservation) agentSource(agentReservation.scope, "SendMessage")
        if (entry.cancelRequested)
          throw fault(operation, "Send was cancelled before Root admission")
        presentation.begin({ conversationId, sendId, profile: preparedModel.profile })
        // Chat executes via the native child's stdio and retains its policy.
        // Root receives tool work via SSE/HTTP, never a Chat Named Pipe.
        handedToRoot = true
        entry.status = "handoff"
        const admission = await sendSession({ request, model: preparedModel })
        if (!record(admission) || typeof admission.accepted !== "boolean" || admission.sendId !== sendId)
          throw fault(operation, "Root did not confirm the original Send admission")
        if (!admission.accepted) {
          entry.status = "rejected"
          await completeSend(entry)
          prepared = false
          return admission
        }
        entry.status = "accepted"
        // Preserve a newer unsent Composer choice received during admission.
        // A successful ordinary Send itself also proves its actual choice.
        if (composerSelections.get(conversationId) === previousComposer)
          composerSelections.set(conversationId, structuredClone(selection))
        drafts.finishNextSend(conversationId, sendId)
        drafts.bindUnsent(conversationId, sendId)
        if (!entry.terminal) emit("activity", { conversationId, sendId, status: "running" })
        releaseOnTerminal(entry)
        return admission
      } catch (cause) {
        // Once the HTTP admission was sent, a lost/malformed reply cannot
        // establish that Root rejected it. Keep the native lease until the
        // ordered terminal marker arrives, including if the stream fails.
        const rejected = cause?.source === "root"
          && ["validation_error", "not_found", "unavailable", "conflict", "capacity"].includes(cause.type)
        if (handedToRoot && entry.status !== "rejected" && !rejected) {
          entry.status = "uncertain"
          releaseOnTerminal(entry)
          throw cause
        }
        if (entry.status === "rejected") throw cause
        let cleanup
        if (prepared) try { await completeSend(entry, entry.rootFinished) }
        catch (failure) { cleanup = asError(failure, "executor_release") }
        else {
          finish()
          sendJobs.delete(key)
        }
        if (cleanup) throw { source: "chat_workspace", operation, type: "cleanup_error",
          message: "Executor admission and release both failed",
          data: [{ conversationId, sendId }],
          causes: [asError(cause, operation), cleanup] }
        throw cause
      }
    })()
    return entry.admission
    })().finally(() => {
      if (pendingAdmissions.get(conversationId) === reservation) pendingAdmissions.delete(conversationId)
    })
    return reservation.admission
  }
  const writePermission = async (conversationId, action) => {
    const activeAtRequest = [...sendJobs.values()]
      .filter(job => job.conversationId === conversationId).map(job => job.finished)
    const previous = permissionWrites.get(conversationId)
    const operation = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await Promise.all(activeAtRequest)
      if (closing || !workspace.get(conversationId))
        throw fault("permission.request", "Conversation permission owner was closed or deleted")
      return action()
    })
    permissionWrites.set(conversationId, operation)
    try { return await operation }
    finally {
      if (permissionWrites.get(conversationId) === operation)
        permissionWrites.delete(conversationId)
    }
  }
  const trackReadonly = (conversationId, paths) => {
    const link = workspace.get(conversationId)
    if (!link) return
    const previous = readonlyWatchers.get(conversationId)
    if (previous && previous.root === link.repositoryPath
      && JSON.stringify(previous.paths) === JSON.stringify(paths)) return
    previous?.close()
    const close = watchReadonlyFolders(conversationId, link.repositoryPath, paths, (id, directories) => {
      if (closing || !workspace?.get(id)) return
      emit("readonly_folder_changed", { type: "readonly_folder_changed", conversationId: id, directories })
      void reconcileReadonly(id).catch(cause =>
        emit("workspace_error", asError(cause, "readonly_folder_watch")))
    })
    readonlyWatchers.set(conversationId, { root: link.repositoryPath, paths: [...paths], close })
  }
  const reconcileReadonly = async conversationId => {
    await permissionWrites.get(conversationId)
    const preview = await repo("inspectReadOnlyFolders", { conversationId })
    if (!record(preview) || !Array.isArray(preview.paths) || typeof preview.changed !== "boolean")
      throw fault("permission.request", "Workspace returned invalid read-only folder inspection")
    if (!preview.changed) {
      trackReadonly(conversationId, preview.paths)
      return preview.paths
    }
    const existing = readonlyPrunes.get(conversationId)
    if (existing) return existing
    const pruning = writePermission(conversationId, () =>
      workspace.pruneReadOnlyFolders(conversationId))
    readonlyPrunes.set(conversationId, pruning)
    try {
      const result = await pruning
      if (!record(result) || !Array.isArray(result.paths) || typeof result.changed !== "boolean")
        throw fault("permission.request", "Workspace returned invalid folder prune receipt")
      trackReadonly(conversationId, result.paths)
      if (result.changed) emit("readonly_folder_selection",
        { type: "readonly_folder_selection", conversationId, paths: result.paths })
      return result.paths
    } finally { if (readonlyPrunes.get(conversationId) === pruning) readonlyPrunes.delete(conversationId) }
  }
  const permissionRequest = async args => {
    const request = args.request
    if (!record(request) || typeof request.method !== "string")
      throw fault("permission.request", "Expected original Desktop permission request")
    const id = identifier(request, "conversationId", "permission.request")
    if (!workspace.get(id)) throw fault("permission.request", "Unknown linked conversation", [{ conversationId: id }])
    const name = request.method
    if (name === "get_access" || name === "get_filesystem_mode" || name === "get_host_loopback") {
      await permissionWrites.get(id)
      if (name === "get_access") return (await repo("readAccess", { conversationId: id })).id
      return repo(name === "get_filesystem_mode" ? "readFilesystemMode" : "readHostLoopback",
        { conversationId: id })
    }
    if (name === "get_read_only_folders") return reconcileReadonly(id)
    if (name === "set_read_only_folders") {
      const paths = await writePermission(id, () => workspace.saveReadOnlyFolders(id, request.paths))
      trackReadonly(id, paths)
      return paths
    }
    const selections = {
      set_access: ["access", request.access],
      set_permission: [request.field, request.value],
      set_filesystem_mode: ["filesystem_mode", request.mode],
      set_host_loopback: ["host_loopback", request.enabled],
    }
    if (!Object.hasOwn(selections, name))
      throw fault("permission.request", "Unsupported permission method", [{ method: name }])
    const [field, value] = selections[name]
    await writePermission(id, () => workspace.setPermission(id, field, value, choices))
    return true
  }
  const service = {
    initialize: () => bootstrap({}),
    async desktopBootstrap(knownToken, activities) {
      ensureReady("bootstrap")
      await navigationCatalog()
      if (catalog.length === 0 && workspace.list().length === 0 && localConfig.initialRepositoryPath) {
        initialConversation ??= createLinkedConversation(localConfig.initialRepositoryPath,
          localConfig.initialConversationId === "auto" ? "new" : localConfig.initialConversationId)
          .then(async ({ flat }) => {
            selectedConversationId = flat.id
            await navigation.setRecent(flat.id)
            publishWorkspaceCatalog()
          }).finally(() => { initialConversation = undefined })
        await initialConversation
      }
      if (!catalog.some(item => item.id === selectedConversationId))
        selectedConversationId = catalog[0]?.id ?? ""
      return { conversations: catalog, selectedId: selectedConversationId, accessOptions: choices,
        collapsedRepositories: navigation.snapshot().collapsedRepositories,
        uiPreferences: navigation.preferences(),
        ...models.bootstrapCatalog(knownToken),
        activeSends: activities.filter(item => item.status === "running"),
        pendingWorkspaceAccess: pendingApprovals("workspace_access"), pendingExtensionDeploy: [],
        pendingTerminalUnsandboxed: pendingApprovals("terminal_unsandboxed"),
        persistenceIssues: [] }
    },
    handleFonts(req, res, path, url) {
      ensureReady("fonts")
      return fonts.handle(req, res, path, url)
    },
    async fileChangeRows(conversationId) {
      ensureReady("file_changes")
      return (await fileChanges.rows(conversationId)).filter(isRenderItem)
    },
    /** The Desktop Host sends Chat-owned commands straight here, rather than
     * passing them through Root /api and Root→Chat Workspace RPC. */
    async handleDesktopRequest(request) {
      // The loopback control listener rejects browser origins; business
      // messages contain only validated operation data, never a Host token.
      if (!isRequest(request))
        throw fault("chat_request", "Invalid Desktop request")
      if (request.method === "panel_context") {
        ensureReady("panel_context")
        const id = identifier(request, "conversationId", "panel_context")
        const link = workspace.get(id)
        if (!link) throw fault("panel_context", "Unknown Chat-owned conversation", [{ conversationId: id }])
        return { repositoryPath: link.repositoryPath }
      }
      if (request.method === "vendor_conversation") {
        ensureReady("vendor_conversation")
        const extensionId = request.extensionId
        if (typeof extensionId !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(extensionId))
          throw fault("vendor_conversation", "Invalid Host-bound extension identity")
        const catalog = await navigationCatalog()
        if (request.action === "repositories")
          return [...new Set(catalog.map(item => item.repositoryPath))].map(path => ({
            path, name: path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path,
          }))
        if (request.action === "list" || request.action === "query")
          return queryVendorConversations(catalog, { extensionId,
            ...(request.repositoryPath === undefined ? {}
              : { repositoryPath: resolve(request.repositoryPath) }),
          })
        if (request.action === "create") {
          const path = request.repositoryPath
          if (typeof path !== "string" || !isAbsolute(path)
            || !catalog.some(item => relative(item.repositoryPath, resolve(path)) === ""))
            throw fault("vendor_conversation", "Repository is not registered in Chat Workspace")
          const created = await createLinkedConversation(resolve(path), "new", extensionId)
          return { conversationId: created.flat.id }
        }
        const conversationId = identifier(request, "conversationId", "vendor_conversation")
        const link = workspace.get(conversationId)
        const row = catalog.find(item => item.id === conversationId)
        if (!link || link.chat_vendor?.extension_id !== extensionId
          || !row || row.chat_vendor?.extension_id !== extensionId)
          throw fault("vendor_conversation", "Extension cannot control this conversation",
            [{ conversationId }])
        if (request.action === "title") return row.title
        if (request.action === "authorize") return row
        throw fault("vendor_conversation", "Unsupported vendor conversation operation")
      }
      if (request.method === "composer_snapshot") {
        const link = workspace.get(request.conversationId)
        if (!link) throw fault("composer_snapshot", "Conversation is not linked to Chat")
        const selection = models.validateModel({ id: request.conversationId, directory: link.modelDirectory,
          ...(link.chat_vendor ? { chat_vendor: link.chat_vendor } : {}) }, request.items)
        composerSelections.set(request.conversationId, selection)
        return true
      }
      if (request.method === "draft_queue_list") return drafts.list(request.conversationId)
      if (["queue_draft", "remove_draft", "edit_draft", "confirm_draft"].includes(request.method)) {
        const conversationId = request.method === "queue_draft" ? request.input.conversationId : request.conversationId
        const job = [...sendJobs.values()].find(item => item.conversationId === conversationId
          && item.status === "accepted" && !item.rootFinished && !item.cancelRequested)
        if (!job) throw fault(request.method, "No active Send is accepting drafts")
        if (request.method === "queue_draft") return drafts.add(request.input, conversationId, job.sendId)
        if (request.method === "remove_draft")
          return { removed: drafts.remove(conversationId, request.draftId, job.sendId) }
        if (request.method === "edit_draft")
          return drafts.edit(conversationId, request.draftId, request.text, job.sendId)
        const confirmation = drafts.beginConfirm(conversationId, request.draftId, job.sendId, request.requestId)
        if (!confirmation.alreadySubmitting) {
          try {
            await callRoot("root.session.input", { conversationId, sendId: job.sendId,
              inputId: confirmation.draft.id, text: confirmation.draft.text })
          } catch (cause) {
            if (cause?.source === "root" && cause?.operation === "session_input"
              && ["validation_error", "not_found"].includes(cause.type)
              || cause?.source === "sessions_v2" && cause?.operation === "enqueue_user_message"
                && ["validation_error", "state_error", "capacity_error"].includes(cause.type))
              drafts.confirmFailed(conversationId, request.draftId, job.sendId)
            throw cause
          }
        }
        return { accepted: true, draftId: confirmation.draft.id,
          ...(request.requestId === undefined ? {} : { confirmRequestId: request.requestId }) }
      }
      if (request.method === "workspace_access_pending") return pendingApprovals("workspace_access")
      if (request.method === "terminal_unsandboxed_pending") return pendingApprovals("terminal_unsandboxed")
      if (request.method === "extension_deploy_pending") return []
      if (request.method === "workspace_access_decision" || request.method === "terminal_unsandboxed_decision") {
        const approval = toolApprovals.get(request.requestId)
        if (!approval || !approval.displayed || approval.conversationId !== request.conversationId
          || request.method !== approval.action + "_decision")
          throw fault(request.method, "Tool decision is no longer available")
        return finishApproval(approval, request.allow)
      }
      if (request.method === "copy_session_raw" || request.method === "rate_session") {
        if (!workspace.get(request.conversationId))
          throw fault(request.method, "Conversation is not linked to Chat")
        const identity = { conversationId: request.conversationId, sendId: request.sendId }
        return request.method === "copy_session_raw"
          ? callRoot("root.session.transcript", { ...identity, cursor: request.cursor })
          : callRoot("root.session.feedback", { ...identity, rating: request.rating })
      }
      if (request.method === "list_directory")
        return service.handle("repository.list_directory", {
          conversationId: request.conversationId, path: request.path,
        })
      if (request.method === "terminal_finish_early") {
        ensureReady("terminal_finish_early")
        const conversationId = identifier(request, "conversationId", "terminal_finish_early")
        const sendId = identifier(request, "sendId", "terminal_finish_early")
        const jobKey = JSON.stringify([conversationId, sendId])
        const job = sendJobs.get(jobKey)
        if (!job || job.rootFinished || job.status !== "accepted" || !presentation)
          throw fault("terminal_finish_early", "Native Send is not currently owned by Chat",
            [{ conversationId, sendId }])
        if (!await presentation.ownsActiveTerminalRun({ conversationId, sendId,
          toolCallId: request.toolCallId, terminalId: request.terminalId }))
          throw fault("terminal_finish_early", "TerminalRun is no longer the active native tool",
            [{ conversationId, sendId, toolCallId: request.toolCallId, terminalId: request.terminalId }])
        const requestKey = jobKey + "/" + JSON.stringify([request.toolCallId, request.terminalId])
        if (terminalFinishRequests.has(requestKey))
          throw fault("terminal_finish_early", "Terminal finish-early was already requested")
        terminalFinishRequests.add(requestKey)
        // Never retry after an uncertain native command result. Chat owns the
        // terminal's exact active tool and its duplicate-request fence.
        return service.handle("executor.terminal_command", { conversationId, sendId,
          plan: { operation: "terminal_command", action: "finish_early",
            terminalId: request.terminalId,
            ...(request.message === undefined ? {} : { message: request.message }) },
        })
      }
      const permissionMethods = new Set([
        "get_access", "set_access", "set_permission", "get_filesystem_mode",
        "set_filesystem_mode", "get_host_loopback", "set_host_loopback",
        "get_read_only_folders", "set_read_only_folders",
      ])
      if (request.method === "cancel" || request.method === "pause" || request.method === "resume") {
        const conversationId = identifier(request, "conversationId", request.method)
        const job = [...sendJobs.values()].find(candidate => candidate.conversationId === conversationId
          && !candidate.rootFinished && (request.method === "cancel" || request.sendId === candidate.sendId))
        if (!job) throw fault(request.method, "No matching active Send owned by Chat")
        if (request.method === "cancel") {
          job.cancelRequested = true
          closeApprovals(item => item.conversationId === conversationId && item.sendId === job.sendId)
        }
        await callRoot("root.session.control", { action: request.method, conversationId, sendId: job.sendId })
        return { accepted: true, sendId: job.sendId }
      }
      if (request.method === "create") {
        const repositoryPath = requiredPath(request, "repositoryPath", "create")
        const created = await createLinkedConversation(repositoryPath)
        selectedConversationId = created.flat.id
        await navigation.setRecent(created.flat.id)
        publishWorkspaceCatalog()
        return { id: created.flat.id, repositoryPath: created.link.repositoryPath }
      }
      if (request.method === "get_ui_preferences")
        return navigation.preferences()
      if (request.method === "set_ui_preferences") {
        const result = await navigation.setPreferences(request.preferences)
        // Every isolated WebContentsView has its own renderer store. Broadcast
        // the entire persisted snapshot, not just the Web search keyword color.
        emit("ui_preferences_changed", {
          webKeywordColor: result.webKeywordColor ?? "", preferences: result,
        })
        return result
      }
      if (request.method === "rename_conversation") {
        const id = identifier(request, "conversationId", request.method)
        if (!workspace.get(id)) throw fault(request.method, "Conversation is not linked to Chat")
        const title = requiredText(request, "title", request.method).trim()
        const result = await callRoot("root.conversation.title", { conversationId: id, title })
        rememberConversation(result, workspace.get(id))
        publishWorkspaceCatalog()
        return result
      }
      if (request.method === "delete_conversation")
        return service.handle("conversation.delete", { conversationId: request.conversationId })
      if (request.method === "send")
        return service.handle("executor.send", { request })
      if (permissionMethods.has(request.method))
        return service.handle("permission.request", { request })
      if (request.method === "set_collapsed_repositories")
        return service.handle("navigation.set_collapsed", { paths: request.paths })
      if (request.method === "undo_files")
        return service.handle("file_changes.undo", { conversationId: request.conversationId, sendId: request.sendId })
      if (request.method === "mcp_list") return service.handle("mcp.list", {})
      if (request.method === "mcp_create") return service.handle("mcp.create", { server: request.server })
      if (request.method === "mcp_connect")
        return service.handle("mcp.connect", { mcpId: request.mcpId, connected: request.connected })
      throw fault("chat_request", "Request is not owned by Chat Backend", [{ method: request.method }])
    },
    /** Desktop Host -> Chat process directly. Root RPC cannot call this method
     * or provide the active-Session fence for unregister. */
    async handleHostModels(request) {
      ensureReady("host_models")
      if (!record(request)) throw fault("host_models", "Expected model command")
      const previous = models.modelCatalogToken
      let result
      switch (request.method) {
        case "models_reserve":
          result = await models.reserveNamespaces(request.namespaces)
          break
        case "models_register":
          result = await models.registerExtension(request.extensionId, request.models, request.prefixes)
          break
        case "models_unregister":
          result = await models.unregisterExtension(request.extensionId, () => sendJobs.size > 0)
          break
        case "models_refresh":
          result = await models.refreshCatalog()
          break
        default:
          throw fault("host_models", "Unsupported Host model command")
      }
      // Root only receives the confirmed read-only catalog snapshot/event.
      // Wait for its delivery before acknowledging the Host mutation.
      if (models.modelCatalogToken !== previous)
        await emit("model_catalog", await modelSnapshot())
      return result
    },
    async handle(op, args = {}) {
      if (op === "workspace.close") { await close(); return true }
      ensureReady(op)
      if (op === "host.authorize") {
        throw fault("host_authorize", "Legacy token authorization is not a Chat operation")
      }
      if (op === "navigation.snapshot") {
        if (!record(args) || Object.keys(args).length)
          throw fault(op, "Navigation snapshot takes no Root-owned paths")
        return navigationCatalog()
      }
      if (op === "navigation.set_collapsed") {
        if (!record(args) || Object.keys(args).some(key => key !== "paths"))
          throw fault(op, "Invalid Chat navigation mutation")
        await navigation.setCollapsed(args.paths)
        publishWorkspaceCatalog()
        return true
      }
      if (op === "repository.list_directory") {
        const conversationId = identifier(args, "conversationId", op)
        const path = requiredPath(args, "path", op)
        if (Object.keys(args).some(key => key !== "conversationId" && key !== "path")
          || path.length > 32767)
          throw fault(op, "Unexpected Chat-local File Explorer arguments")
        const link = workspace.get(conversationId)
        if (!link) throw fault(op, "Unknown Chat repository")
        // Resolve both ends on Chat's own filesystem, rejecting any junction
        // or symlink traversal that would escape this conversation's repo.
        const root = await realpath(link.repositoryPath)
        const directory = await realpath(path)
        const part = relative(root, directory)
        if (part === ".." || part.startsWith(".." + sep) || isAbsolute(part))
          throw fault(op, "Explorer directory escapes the Chat-owned repository")
        if (!(await stat(directory)).isDirectory())
          throw fault(op, "Explorer target is not a directory")
        const entries = await readdir(directory, { withFileTypes: true })
        const alphabetical = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
          || alphabetical.compare(a.name, b.name) || a.name.localeCompare(b.name))
        return entries.map(entry => ({
          name: entry.name, path: join(directory, entry.name),
          type: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory"
            : entry.isFile() ? "file" : "other",
        }))
      }
      if (op === "permission.request") return permissionRequest(args)
      if (op === "permission.workspace_decision") {
        const conversationId = identifier(args, "conversationId", op)
        const sendId = requiredText(args, "sendId", op)
        if (!record(args) || Object.keys(args).some(key => !["conversationId", "sendId", "path"].includes(key)))
          throw fault(op, "Unexpected workspace decision field")
        if (!sendJobs.has(JSON.stringify([conversationId, sendId])) || !dispatcher)
          throw fault(op, "There is no Chat-owned active Send for this access decision")
        const link = workspace.get(conversationId)
        if (!link) throw fault(op, "Unknown Chat-owned repository link")
        // The requested path belongs to Chat's machine, not Root's. Invalid
        // or missing paths never enter Root's user-consent queue.
        const path = await externalWorkspaceDirectory(args.path,
          link.repositoryPath, normalize_error)
        if (path === null) return { action: "deny" }
        const held = await dispatcher.readRepository(conversationId, "readFilesystemMode")
        if (!held.active || typeof held.value !== "string")
          throw fault(op, "The active Chat lease has no filesystem mode")
        // Return only a capability decision; never reveal the mode or policy
        // used to make it to Root.
        if (held.value === "workspace_rw_deny") return { action: "deny" }
        if (held.value === "workspace_rw_auto") return { action: "grant", path }
        if (held.value === "workspace_rw_ask" || held.value === "workspace_ro_ask")
          return { action: "prompt", path }
        throw fault(op, "Chat repository has an invalid filesystem mode")
      }
      if (op === "executor.send") return executorSend(args)
      if (op === "executor.tool_dispatch") {
        if (!dispatcher?.toolDispatch) throw fault(op, "Chat executor owner is unavailable")
        const conversationId = identifier(args, "conversationId", op)
        const sendId = requiredText(args, "sendId", op)
        const turnId = requiredText(args, "turnId", op)
        const toolIndex = requiredText(args, "toolIndex", op)
        const toolCallId = requiredText(args, "toolCallId", op)
        if (!/^[1-9][0-9]*$/.test(turnId) || !/^(0|[1-9][0-9]*)$/.test(toolIndex)
          || !record(args.packet))
          throw fault(op, "Invalid exact native tool routing envelope")
        return dispatcher.toolDispatch(conversationId, sendId,
          { turnId, toolIndex, toolCallId }, args.packet)
      }
      if (op === "executor.tool_finish") {
        if (!dispatcher?.toolFinish) throw fault(op, "Chat executor owner is unavailable")
        if (!record(args.packet)) throw fault(op, "Invalid native finish packet")
        return dispatcher.toolFinish(identifier(args, "conversationId", op),
          requiredText(args, "sendId", op), args.packet)
      }
      if (op === "executor.terminal_command") {
        if (!terminalInbox || !dispatcher || !terminalExecutable)
          throw fault(op, "Chat-owned terminal runtime is unavailable")
        // Root is allowed to provide routing identity and the native plan only.
        // In particular, never accept a Root-supplied path, policy or Hub route.
        if (Object.keys(args).some(key => !["conversationId", "sendId", "plan"].includes(key)))
          throw fault(op, "Terminal control cannot supply Chat-local resource metadata")
        const conversationId = identifier(args, "conversationId", op)
        const link = workspace.get(conversationId)
        if (!link) throw fault(op, "Terminal command has no linked Chat Workspace owner",
          [{ conversationId }])
        const plan = args.plan
        if (!record(plan) || (plan.operation !== "terminal_shutdown"
          && (plan.operation !== "terminal_command" || plan.action !== "finish_early"
            || typeof plan.terminalId !== "string" || !/^term-[A-Za-z0-9_-]+$/.test(plan.terminalId)
            || (plan.message !== undefined && (typeof plan.message !== "string"
              || Buffer.byteLength(plan.message, "utf8") > 16_384))))
          || (plan.operation === "terminal_shutdown" && Object.keys(plan).some(k => k !== "operation"))
          || (plan.operation === "terminal_command" && Object.keys(plan).some(k =>
            !["operation", "action", "terminalId", "message"].includes(k))))
          throw fault(op, "Invalid trusted terminal control plan")
        if (plan.operation === "terminal_command") {
          const sendId = requiredText(args, "sendId", op)
          if (sendId.length > 160 || /[\u0000-\u001f\u007f]/.test(sendId))
            throw fault(op, "Invalid terminal Send identity")
          const key = JSON.stringify([conversationId, sendId])
          const job = sendJobs.get(key)
          if (!job || !job.admission)
            throw fault(op, "Terminal control Send is not active", [{ conversationId, sendId }])
          // A Send is inserted before its model is admitted. The native control
          // may run only after Root confirms that THIS Send was accepted.
          const admitted = await job.admission
          if (admitted?.accepted !== true || sendJobs.get(key) !== job)
            throw fault(op, "Terminal control Send was not admitted or already finished",
              [{ conversationId, sendId }])
        } else if (args.sendId !== undefined) {
          throw fault(op, "Terminal shutdown takes conversation identity only")
        }
        const directory = await resolveChatTerminalDirectory(
          workspace.workspaceRoot, conversationId, link)
        // Active Send owns repo.json via native lease. Read that same Chat
        // policy handle instead of racing a second Windows file-lock open.
        const readPolicy = async (name, fallback) => {
          const held = await dispatcher.readRepository(conversationId, name)
          return held.active ? held.value : fallback()
        }
        const choice = await readPolicy("readAccess", () => workspace.readAccess(conversationId, choices))
        const network = choice?.network_access
        const hostLoopback = await readPolicy("readHostLoopback",
          () => workspace.readHostLoopback(conversationId))
        if (!["none", "internet_client"].includes(network) || typeof hostLoopback !== "boolean")
          throw fault(op, "Chat has no valid selected terminal network policy")
        const value = await runChatTerminalCommand({
          conversationId, repositoryPath: link.repositoryPath, conversationDirectory: directory,
          executable: terminalExecutable, runtimePath, network, hostLoopback,
          delta: { endpoint: terminalInbox.endpoint, address: terminalInbox.address },
          plan, connect: HubChannel.connect,
        })
        if (plan.operation === "terminal_shutdown") {
          if (!record(value) || value.stopped !== true)
            throw fault(op, "Native terminal did not confirm shutdown", [{ conversationId }])
          // Root may delete the conversation only after original output is
          // processed by Chat's presentation and this local inbox ACKed it.
          if (!terminalPump) throw fault(op, "Chat terminal delta owner is unavailable")
          await terminalPump.drain(conversationId)
        }
        return value
      }
      if (op === "conversation.create") {
        const repositoryPath = requiredPath(args, "repositoryPath", op)
        const id = args.conversationId === undefined || args.conversationId === "new"
          ? "new" : identifier(args, "conversationId", op)
        if (args.extensionId !== undefined) requiredText(args, "extensionId", op)
        const result = await createLinkedConversation(repositoryPath, id, args.extensionId)
        return { id: result.flat.id, title: result.flat.title,
          directory: result.flat.directory, databaseFile: result.flat.databaseFile,
          link: result.link }
      }
      if (op === "conversation.select") {
        const id = identifier(args, "conversationId", op)
        const link = workspace.get(id)
        if (!link) throw fault(op, "Conversation is not linked to a repository", [{ conversationId: id }])
        await navigation.setRecent(id)
        selectedConversationId = id
        return link
      }
      if (op === "conversation.delete") {
        const id = identifier(args, "conversationId", op)
        if (!workspace.get(id)) throw fault(op, "Conversation has no Workspace repository link",
          [{ conversationId: id }])
        if (deletingConversations.has(id) || activeJob(id) || pendingAdmissions.has(id)
          || agentReservations.has(id) || nextHandoffs.has(id) || undoJobs.has(id))
          throw fault(op, "Conversation has an active Send, admission, deletion or Undo")
        deletingConversations.add(id)
        try {
        // The order is intentional: a failed Root delete MUST NOT touch the
        // Workspace index, repo.json, model selection or permissions.
        const receipt = await callRoot("root.conversation.delete", { conversationId: id })
        if (!record(receipt) || receipt.deletedId !== id)
          throw fault(op, "Root did not confirm flat conversation deletion", [{ conversationId: id }])
        await workspace.unlink(id)
        drafts.clear(id)
        for (const key of agentNextSends)
          if (key.startsWith(id + "\0")) agentNextSends.delete(key)
        composerSelections.delete(id)
        readonlyWatchers.get(id)?.close()
        readonlyWatchers.delete(id)
        const remaining = workspace.list()
        const recentId = navigation.snapshot().recentConversationId
        const selectedId = recentId === id
          ? remaining[0]?.conversationId ?? null
          : remaining.some(link => link.conversationId === recentId) ? recentId
            : remaining[0]?.conversationId ?? null
        if (recentId === id) await navigation.setRecent(selectedId)
        if (selectedConversationId === id) selectedConversationId = selectedId ?? ""
        catalog = catalog.filter(item => item.id !== id)
        catalogRevision++
        publishWorkspaceCatalog()
        return { deletedId: id, selectedId, conversations: catalog }
        } finally { deletingConversations.delete(id) }
      }
      if (op === "file_changes.finish") {
        if (!presentation) throw fault(op, "Chat presentation is not available")
        return presentation.fileChangesFinish({
          conversationId: identifier(args, "conversationId", op),
          sendId: requiredText(args, "sendId", op), through: args.through,
        })
      }
      if (op === "file_changes.undo") {
        if (!fileChanges) throw fault(op, "Chat File Undo owner is not available")
        const conversationId = identifier(args, "conversationId", op)
        const sendId = requiredText(args, "sendId", op)
        if (undoJobs.has(conversationId) || activeJob(conversationId) || pendingAdmissions.has(conversationId)
          || agentReservations.has(conversationId) || nextHandoffs.has(conversationId)
          || deletingConversations.has(conversationId))
          throw fault(op, "Conversation is busy", [{ conversationId }])
        undoJobs.add(conversationId)
        try { return await fileChanges.undo({ conversationId, sendId }) }
        finally { undoJobs.delete(conversationId) }
      }
      if (op.startsWith("presentation.")) {
        if (op === "presentation.close" && !presentation) return true
        if (!presentation) throw fault(op, "Workspace presentation owner is unavailable")
        const action = op.slice("presentation.".length)
        switch (action) {
          case "payloadTypes": return presentation.payloadTypes()
          case "displayDelta": return presentation.displayDelta(args)
          case "start": return presentation.start(args)
          case "begin": return presentation.begin(args)
          case "finish": return presentation.finish(args)
          case "checkpoint": return presentation.checkpoint(args)
          case "flush": return presentation.flush(args)
          case "flushOwner": return presentation.flushOwner(args)
          case "recover": return presentation.recover(args)
          case "restore": return presentation.restore(args)
          case "nativeCommands": return presentation.nativeCommands(args)
          case "ownsActiveTerminalRun": return presentation.ownsActiveTerminalRun(args)
          case "terminal": return presentation.terminal(args)
          case "markFailedUserMessage": return presentation.markFailedUserMessage(args)
          case "close":
            if (sendJobs.size) throw fault(op, "Cannot close the event stream with active Sends")
            await presentation.close(); presentation = undefined; return true
          default: throw fault(op, "Unsupported Workspace presentation operation")
        }
      }
      if (op === "executor.start") {
        if (!record(args) || Object.keys(args).length !== 0)
          throw fault(op, "Root cannot provide Chat-local executor, MCP or terminal IPC paths")
        if (dispatcher) throw fault(op, "An executor service is already started")
        if (!localConfig) throw fault(op, "Chat-local bootstrap must complete before executor startup")
        const executable = localConfig.nativeExecutable
        const endpoint = process.platform === "win32"
          ? "\\\\.\\pipe\\hh-chat-terminal-delta-" + randomUUID()
          : "/tmp/hh-chat-terminal-delta-" + randomUUID() + ".sock"
        const channel = await HubChannel.own(endpoint, executable)
        let inbox, pump, policy, mcp
        try {
          inbox = createTerminalDeltaInbox(channel, {
            onError: cause => emit("workspace_error", asError(cause, "terminal_inbox")),
          })
          await inbox.start()
          pump = createChatTerminalDeltaPump({
            inbox,
            present: (conversationId, batch) => {
              if (!presentation) throw fault("terminal_delta", "Chat presentation is unavailable")
              return presentation.terminal({ conversationId, batch })
            },
            report: cause => emit("workspace_error", asError(cause, "terminal_delta")),
          })
          // The native MCP manager and its service are Chat-local, sharing
          // Chat's own Hub. Never inherit Root's machine-specific MCP pipe.
          mcp = await createMcpManager({
            path: localConfig.mcpConfigPath,
            endpoint: inbox.endpoint, executable,
            onCatalog: (servers, revision) => emit("mcp_catalog", { servers, revision }),
            onError: cause => emit("workspace_error", asError(cause, "mcp")),
          }, { startPeer: startChatMcpPeer })
          void mcp.restore().catch(cause =>
            emit("workspace_error", asError(cause, "mcp_restore")))
          policy = await createWorkspaceToolPolicyOwner({
            nativeExecutable: executable,
            runtimeConfigPath: localConfig.runtimePath,
            workspaceConfigPath: localConfig.workspaceConfigPath,
            terminalDelta: { endpoint: inbox.endpoint, address: inbox.address },
            mcp: mcp.route,
          }, {
            // The only override is from THIS Chat process' local env/TOML,
            // never a Root-supplied bootstrap path.
            readWorkspaceRepositoryConfig: async configPath => {
              const configured = await readWorkspaceRepositoryConfig(configPath)
              return { ...configured, workspaceRoot: localConfig.workspaceRoot }
            },
            repository: workspace,
          })
          const owner = createSessionToolExecutorOwner({
            executable, resolvePolicy: policy.resolvePolicy, approveTool,
            listConversations: listAgentConversations, sendMessage: sendAgentMessage,
            report: cause => emit("workspace_error", asError(cause, "tool_executor")),
            reportProgress: async progress => {
              if (await callRoot("root.tool.progress", progress) !== true)
                throw fault("tool_progress", "Root did not acknowledge native tool progress")
            },
          })
          dispatcher = { prepare: owner.prepare, release: owner.release,
            toolDispatch: owner.toolDispatch, toolFinish: owner.toolFinish,
            readRepository: policy.readActiveRepository,
            async close() { try { await owner.close() } finally { await policy.close() } } }
          terminalInbox = inbox
          terminalPump = pump
          terminalExecutable = executable
          mcpManager = mcp
        } catch (cause) {
          for (const dispose of [
            () => pump?.close(), () => mcp?.close(),
            () => inbox ? inbox.close() : channel.close(),
            () => policy?.close(),
          ]) {
            try { await dispose() }
            catch (cleanup) { emit("workspace_error", asError(cleanup, "executor_start_cleanup")) }
          }
          throw cause
        }
        return true
      }
      if (op === "executor.close") {
        if (sendJobs.size || pendingAdmissions.size || agentReservations.size || nextHandoffs.size)
          throw fault(op, "Cannot close leased native executors before Root Send completion",
            [{ activeSends: sendJobs.size }])
        const failures = []
        for (const [operation, dispose] of [
          ["executor_close", async () => { await dispatcher?.close(); dispatcher = undefined }],
          ["terminal_pump_close", async () => { await terminalPump?.close(); terminalPump = undefined }],
          ["mcp_close", async () => { await mcpManager?.close(); mcpManager = undefined }],
          ["terminal_inbox_close", async () => { await terminalInbox?.close(); terminalInbox = undefined }],
        ]) {
          try { await dispose() } catch (cause) {
            failures.push(asError(cause, operation))
          }
        }
        terminalExecutable = undefined
        if (failures.length) throw { source: "chat_workspace", operation: "executor.close",
          type: "cleanup_error", message: "Chat terminal/executor cleanup failed",
          data: [], causes: failures }
        return true
      }
      if (op.startsWith("mcp.")) {
        if (!mcpManager) throw fault(op, "Chat-local MCP owner is unavailable")
        if (!record(args)) throw fault(op, "Invalid MCP request")
        if (op === "mcp.list") {
          if (Object.keys(args).length) throw fault(op, "MCP list takes no arguments")
          return mcpManager.list()
        }
        if (op === "mcp.create") {
          if (Object.keys(args).length !== 1 || !record(args.server))
            throw fault(op, "MCP create requires the original server configuration")
          return mcpManager.create(args.server)
        }
        if (op === "mcp.connect") {
          if (Object.keys(args).length !== 2 || typeof args.mcpId !== "string"
            || typeof args.connected !== "boolean")
            throw fault(op, "Invalid local MCP connection identity")
          return mcpManager.connect(args.mcpId, args.connected)
        }
        throw fault(op, "Unsupported Chat MCP operation")
      }
      if (op === "fonts.http") return fontHttp(fonts, args)
      if (op.startsWith("repository.")) return repo(op.slice("repository.".length), args)
      if (op === "lease.close" || op === "repository.releaseAccess") {
        const leaseId = requiredText(args, "leaseId", op)
        const lease = leases.get(leaseId)
        if (!lease) throw fault(op, "Unknown native repository access lease")
        await lease.close()
        leases.delete(leaseId)
        return true
      }
      if (op.startsWith("model.")) return model(op.slice("model.".length), args)
      throw fault(op, "Unsupported Workspace Backend operation")
    },
    close,
  }
  return service
}
