/** HTTP transport for the independently started Chat Workspace service.
 * Chat Workspace is the HTTP client: Root never spawns it or connects to its
 * listener. Only named Root capabilities cross this endpoint; no tool or
 * repository policy is implemented by Root. */
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { STORE_OPERATIONS } from "@hh/conversation-store"
import type { WorkspaceBackendRpc } from "./workspace_rpc.contract.js"
import type { PrivateWorkspaceRequest } from "../server.contract.js"

type RecordValue = Record<string, unknown>
type Pending = { operation: string; transport: "poll" | "sse"
  resolve(value: unknown): void; reject(cause: unknown): void }
type Command = { id: string; op: string; args: unknown }
type RootCapabilities = {
  bootstrap: RecordValue
  /** Root resolves the actual conversation DB location locally, by identity.
   * Chat never supplies or learns a Root filesystem path on this route. */
  databaseInvoke?(name: string, input: RecordValue, conversationId: string): Promise<unknown>
  rootRequest?(input: unknown): Promise<unknown>
  conversationList?(): Promise<unknown>
  conversationCreate?(conversationId: string): Promise<unknown>
  conversationConfirm?(conversationId: string): Promise<unknown>
  /** Chat has linked the confirmed flat row and pushed its catalog snapshot;
   * Root installs only its own native/SQLite owner after reconciliation. */
  conversationInstall?(conversationId: string): Promise<unknown>
  conversationRollback?(conversationId: string): Promise<unknown>
  conversationDelete?(conversationId: string): Promise<unknown>
  /** Trusted original native executor progress into the pending Root Session. */
  toolProgress?(args: RecordValue): Promise<unknown>
  /** Chat → Root HTTP reply for a previously emitted SSE tool_request. */
  toolResult?(args: RecordValue): Promise<unknown> | unknown
  /** Read-only migration of a pre-split Root-owned Undo manifest and its
   * attempt history, looked up ONLY by Root catalog identity. */
  fileUndoArchiveRead?(conversationId: string, sendId: string): Promise<unknown>
  /** Chat has executed native edit_file; Root persists its original UI event. */
  fileUndoUpdate?(args: RecordValue): Promise<unknown>
  /** Chat owns native Undo; this only clears an unfinished Root-side progress
   * reservation after a failed Chat execution. Never performs filesystem Undo. */
  fileUndoAbort?(conversationId: string, sendId: string): Promise<unknown>
}

const object = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const fail = (operation: string, message: string, data: unknown[] = []): HHError => ({
  source: "backend", operation, type: "protocol_error", message, data, causes: [],
})

export function createWorkspaceHttpRpc(): WorkspaceBackendRpc & {
  bootstrapRoot(input: RootCapabilities): Promise<void>
  attachSessionSse(publish: (frame: PrivateWorkspaceRequest) => void): void
  handle(request: unknown): Promise<unknown>
} {
  let counter = 0
  let closed = false
  let ready: unknown
  let root: RootCapabilities | undefined
  let poll: ((command: Command | null) => void) | undefined
  const queue: Command[] = []
  const pending = new Map<string, Pending>()
  const finishedSseReplies = new Map<string, string>()
  const events = new Set<(name: string, payload: unknown) => void>()
  let sessionPublisher: ((frame: PrivateWorkspaceRequest) => void) | undefined

  const call = (op: string, args?: unknown): Promise<unknown> => {
    if (closed) return Promise.reject(fail("workspace_http", "Workspace HTTP bridge was closed"))
    if (pending.size >= 1024) return Promise.reject(fail("workspace_http", "Workspace RPC queue is full"))
    const command: Command = { id: String(++counter), op, args: args ?? {} }
    const transport = sessionPublisher && op !== "workspace.bootstrap" ? "sse" : "poll"
    const answer = new Promise<unknown>((resolve, reject) => {
      pending.set(command.id, { operation: op, transport, resolve, reject })
    })
    if (transport === "sse") {
      try {
        sessionPublisher!({ kind: "workspace_request", requestId: command.id,
          operation: op, args: command.args })
      } catch (cause) {
        pending.delete(command.id)
        return Promise.reject(cause)
      }
      return answer
    }
    if (poll) {
      const deliver = poll
      poll = undefined
      deliver(command)
    } else queue.push(command)
    return answer
  }

  const reverse = async (packet: RecordValue): Promise<unknown> => {
    if (!root) throw fail("workspace_http", "Root capabilities are not ready")
    if (!object(packet.args)) throw fail("workspace_http", "Malformed reverse operation arguments")
    if (packet.op === "root.workspace.result") {
      const args = packet.args
      if (typeof args.requestId !== "string" || !/^[1-9][0-9]*$/.test(args.requestId)
        || typeof args.operation !== "string" || !args.operation
        || args.operation.length > 128 || !Object.hasOwn(args, "value")
        || !Object.hasOwn(args, "error")
        || Object.keys(args).sort().join(",") !== "error,operation,requestId,value"
        || args.error !== null && (!is_hh_error(args.error) || args.value !== null))
        throw fail("workspace_http", "Invalid Chat-owned SSE result receipt")
      const fingerprint = JSON.stringify(args)
      const previous = finishedSseReplies.get(args.requestId)
      if (previous !== undefined) {
        if (previous !== fingerprint)
          throw fail("workspace_http", "An acknowledged SSE result changed its identity or payload")
        return true
      }
      const waiting = pending.get(args.requestId)
      if (!waiting || waiting.transport !== "sse" || waiting.operation !== args.operation)
        throw fail("workspace_http", "Unknown or mismatched SSE operation result",
          [{ requestId: args.requestId, operation: args.operation }])
      pending.delete(args.requestId)
      finishedSseReplies.set(args.requestId, fingerprint)
      if (finishedSseReplies.size > 2048)
        finishedSseReplies.delete(finishedSseReplies.keys().next().value!)
      if (args.error === null) waiting.resolve(args.value)
      else waiting.reject(args.error)
      return true
    }
    if (packet.op === "root.conversation.list") {
      if (!root.conversationList) throw fail("workspace_http", "Root flat catalog capability is unavailable")
      return root.conversationList()
    }
    if (typeof packet.op === "string" && packet.op.startsWith("root.conversation.")) {
      const id = packet.args.conversationId
      if (typeof id !== "string" || !/^(?:new|[a-zA-Z0-9][a-zA-Z0-9_-]{0,159})$/.test(id))
        throw fail("workspace_http", "Invalid flat conversation ID")
      if (packet.op === "root.conversation.create" && root.conversationCreate)
        return root.conversationCreate(id)
      if (id === "new") throw fail("workspace_http", "Only creation accepts a new conversation ID")
      if (packet.op === "root.conversation.confirm" && root.conversationConfirm)
        return root.conversationConfirm(id)
      if (packet.op === "root.conversation.install") {
        if (!root.conversationInstall || Object.keys(packet.args).length !== 1)
          throw fail("workspace_http", "Invalid Chat conversation install envelope")
        return root.conversationInstall(id)
      }
      if (packet.op === "root.conversation.rollback" && root.conversationRollback)
        return root.conversationRollback(id)
      if (packet.op === "root.conversation.delete" && root.conversationDelete)
        return root.conversationDelete(id)
      throw fail("workspace_http", "Unapproved Root conversation operation")
    }
    if (packet.op === "root.database.invoke") {
      const { name, input, conversationId } = packet.args
      if (typeof name !== "string" || !Object.values(STORE_OPERATIONS).includes(name as never)
        || typeof conversationId !== "string"
        || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(conversationId)
        || !object(input) || Object.hasOwn(input, "directory") || Object.hasOwn(input, "file")
        || Object.hasOwn(input, "protocol_registry_path")
        || Object.keys(packet.args).some(key => !["name", "input", "conversationId"].includes(key))
        || !root.databaseInvoke)
        throw fail("workspace_http", "Unapproved Conversation Store operation")
      const result = await root.databaseInvoke(name, input, conversationId)
      if (!object(result) || !Object.hasOwn(result, "value") || !Object.hasOwn(result, "error")
        || result.error !== null && !is_hh_error(result.error))
        throw fail("workspace_http", "Conversation Store capability returned invalid Result")
      return result
    }
    if (packet.op === "root.file_changes.read") {
      const { conversationId, sendId } = packet.args
      if (typeof conversationId !== "string"
        || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(conversationId)
        || typeof sendId !== "string" || !/^(?:[a-zA-Z0-9_-]{1,160}|tool-send:[a-f0-9]{64})$/.test(sendId)
        || Object.keys(packet.args).some(key => key !== "conversationId" && key !== "sendId")
        || !root.fileUndoArchiveRead)
        throw fail("workspace_http", "Invalid historical Undo archive request")
      return root.fileUndoArchiveRead(conversationId, sendId)
    }
    if (packet.op === "root.file_changes.update") {
      const { conversationId, sendId, phase, row, result } = packet.args
      if (typeof conversationId !== "string"
        || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(conversationId)
        || typeof sendId !== "string" || !sendId || sendId.length > 160
        || !["start", "result", "complete", "confirmed"].includes(String(phase))
        || !object(row) || row.type !== "file_changes"
        || (phase === "result" ? !object(result) : result !== undefined)
        || Object.keys(packet.args).some(key => !["conversationId", "sendId", "phase", "row", "result"].includes(key))
        || !root.fileUndoUpdate)
        throw fail("workspace_http", "Invalid Chat Undo persistence envelope")
      return root.fileUndoUpdate(packet.args)
    }
    if (packet.op === "root.file_undo.abort") {
      const { conversationId, sendId } = packet.args
      if (typeof conversationId !== "string"
        || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(conversationId)
        || typeof sendId !== "string" || !/^(?:[a-zA-Z0-9_-]{1,160}|tool-send:[a-f0-9]{64})$/.test(sendId)
        || Object.keys(packet.args).some(key => key !== "conversationId" && key !== "sendId")
        || !root.fileUndoAbort)
        throw fail("workspace_http", "Invalid Chat Undo abort request")
      return root.fileUndoAbort(conversationId, sendId)
    }
    if (packet.op === "root.request") {
      const request = object(packet.args.request) ? packet.args.request : packet.args
      if (!object(request) || !["bootstrap", "set_ui_preferences"].includes(String(request.method))
        || !root.rootRequest)
        throw fail("workspace_http", "Unapproved Root Host request")
      return root.rootRequest(request)
    }
    if (packet.op === "root.tool.progress") {
      const args = packet.args
      if (!root.toolProgress || typeof args.conversationId !== "string"
        || typeof args.sendId !== "string" || typeof args.turnId !== "string"
        || typeof args.toolIndex !== "string" || typeof args.toolCallId !== "string"
        || typeof args.requestId !== "string" || !Number.isSafeInteger(args.offset)
        || !Array.isArray(args.events) || args.events.length > 1024)
        throw fail("workspace_http", "Invalid trusted native tool progress envelope")
      return root.toolProgress(args)
    }
    if (packet.op === "root.tool.result") {
      const args = packet.args
      if (!root.toolResult || typeof args.requestId !== "string"
        || typeof args.conversationId !== "string" || typeof args.sendId !== "string"
        || (args.operation !== "executor.tool_dispatch" && args.operation !== "executor.tool_finish")
        || args.operation === "executor.tool_dispatch"
          && [args.turnId, args.toolIndex, args.toolCallId].some(value => typeof value !== "string" || !value)
        || !object(args.packet))
        throw fail("workspace_http", "Invalid trusted Native tool result envelope")
      return root.toolResult(args)
    }
    throw fail("workspace_http", "Unknown reverse Root capability")
  }

  return {
    get bootstrap() { return ready },
    call,
    attachSessionSse(publish) {
      if (closed || sessionPublisher || !root || ready === undefined
        || pending.size || queue.length || typeof publish !== "function")
        throw fail("workspace_http", "Workspace SSE transport cannot be attached before bootstrap settles")
      sessionPublisher = publish
    },
    onEvent(listener) { events.add(listener); return () => events.delete(listener) },
    async bootstrapRoot(input) {
      if (closed || root) throw fail("workspace_http", "Workspace Root bootstrap was already started")
      root = input
      ready = await call("workspace.bootstrap", input.bootstrap)
    },
    async handle(input) {
      if (closed) throw fail("workspace_http", "Workspace HTTP bridge was closed")
      if (!object(input) || typeof input.type !== "string")
        throw fail("workspace_http", "Malformed Workspace HTTP request")
      switch (input.type) {
        case "poll": {
          // The independent Workspace client may connect immediately after
          // root_ready, before Session/model capabilities finish initializing.
          // Hold its poll until Root queues the actual bootstrap request.
          const next = queue.shift()
          if (next) return next
          if (poll) throw fail("workspace_http", "Another Workspace poll is already active")
          return new Promise<Command | null>(done => {
            const timer = setTimeout(() => {
              if (poll === finish) poll = undefined
              done(null)
            }, 15000)
            timer.unref?.()
            const finish = (job: Command | null) => { clearTimeout(timer); done(job) }
            poll = finish
          })
        }
        case "reply": {
          if (typeof input.id !== "string" || !Object.hasOwn(input, "value")
            || !Object.hasOwn(input, "error") || input.error !== null && !is_hh_error(input.error))
            throw fail("workspace_http", "Malformed Workspace reply")
          const waiting = pending.get(input.id)
          if (!waiting || waiting.transport !== "poll")
            throw fail("workspace_http", "Unknown Workspace poll reply correlation", [{ id: input.id }])
          pending.delete(input.id)
          if (input.error === null) waiting.resolve(input.value)
          else waiting.reject(input.error)
          return true
        }
        case "reverse": return reverse(input)
        case "event": {
          if (typeof input.name !== "string" || !input.name || input.name.length > 128)
            throw fail("workspace_http", "Malformed Workspace event name")
          for (const listener of events) listener(input.name, input.payload)
          return true
        }
        default: throw fail("workspace_http", "Unsupported Workspace HTTP operation")
      }
    },
    async close() {
      if (closed) return
      closed = true
      poll?.(null)
      poll = undefined
      queue.length = 0
      const reason = fail("workspace_http", "Root HTTP bridge closed")
      for (const waiter of pending.values()) waiter.reject(reason)
      pending.clear()
      events.clear()
    },
  }
}
