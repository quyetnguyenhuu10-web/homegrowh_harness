import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { HubChannel } from "@hh/message-hub/channel"
import { Worker } from "node:worker_threads"
import { STORE_OPERATIONS } from "@hh/conversation-store"
import { invokeSessionModel, invokeSessionRuntime } from "@hh/session-runtime-v2"
import { createTerminalDeltaInbox } from "@hh/desktop-session"
import { decodeWire, encodeWire, error, isRequest, object, type HostEvent } from "@hh/desktop-protocol"
import { readConfig } from "./backend/config.js"
import type { ReadonlyFolderEvent } from "./readonly_folder_event.js"
import { createMcpManager } from "@hh/mcp-workspace"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mcpError } from "@hh/mcp-workspace"
import type { McpPeer } from "./native_mcp_peer.contract.js"
import { createWorkspaceServerOwner } from "./server.shared_leaf.js"
import type { ChatWorkspaceServer } from "./server.contract.js"
import { openBackendEventJournal } from "./event_journal.shared_leaf.js"
import { openSequenceJournal } from "@hh/sequence-journal"

/** Backend Public and standalone HTTP Public consume the same actual server
 * lifecycle while composing their canonical protocol/error capabilities
 * independently, without depending on each other's Public modules. */
const { openChatWorkspaceServer } = createWorkspaceServerOwner({
  createServer, normalize_error, isRequest,
})

/** The executable composition supplies the real Public backend owner. This
 * runtime never imports a second Public implementation, and the backend stays
 * independently testable without duplicating its Session or persistence API. */
type ChatWorkspaceHost = {
  close(): Promise<void>
  request: Parameters<typeof openChatWorkspaceServer>[1]
  uploadImage: NonNullable<Parameters<typeof openChatWorkspaceServer>[2]>["upload"]
  readImage: NonNullable<Parameters<typeof openChatWorkspaceServer>[2]>["read"]
  listExplorerDirectory: NonNullable<Parameters<typeof openChatWorkspaceServer>[3]>["list"]
  fonts: NonNullable<Parameters<typeof openChatWorkspaceServer>[4]>
}

type CreateDesktopHost = (
  config: Awaited<ReturnType<typeof readConfig>>,
  registry: LibraryRegistry,
  emit: (event: HostEvent) => void,
  terminal: { inbox: ReturnType<typeof createTerminalDeltaInbox>; endpoint: string; address: string },
  mcp?: Awaited<ReturnType<typeof createMcpManager>>,
  onReadonlyFolderEvent?: (event: ReadonlyFolderEvent) => void,
) => Promise<ChatWorkspaceHost>

/** Chat Workspace owns chat/Session lifecycle and HTTP/SSE history transport.
 * SQLite operations belong to the independent Conversation Store provider.
 * Desktop Host launches this owner and displays its URL; it never
 * receives, proxies, stores or paginates conversation events.
 *
 * The right-panel mount remains a separate Host operation.
 */
export async function runChatWorkspace(createDesktopHost: CreateDesktopHost): Promise<void> {
  if (typeof createDesktopHost !== "function")
    throw error("bootstrap", "Executable composition did not supply the Desktop Host capability")
  // Server opt-in must fail BEFORE config, Message Hub, native Session spawn,
  // or any HTTP readiness output. Empty explicitly supplied env also fails.
  const ownerToken = process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
  if (ownerToken !== undefined && !/^[0-9a-f]{64}$/.test(ownerToken))
    throw error("bootstrap", "Invalid HH_CHAT_GATEWAY_OWNER_TOKEN: expected 64 lowercase hex characters")
  // Never let native Session/MCP/terminal child processes inherit this
  // server-only capability. The validated value remains in this HTTP owner's
  // local closure, not the process environment or public readiness stream.
  if (ownerToken !== undefined) delete process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
  const root = process.env.HH_DESKTOP_ROOT
  if (!root) throw error("bootstrap", "Missing Chat Workspace root")
  const config = await readConfig({
    root, workspace: process.env.HH_DESKTOP_WORKSPACE,
    conversationId: process.env.HH_DESKTOP_CONVERSATION,
    runtimePath: process.env.HH_DESKTOP_RUNTIME,
    databaseRoot: process.env.HH_DESKTOP_DATABASE_ROOT,
    mcpConfigPath: process.env.HH_DESKTOP_MCP_CONFIG,
    modelRegistrationGrant: process.env.HH_DESKTOP_MODEL_GRANT,
  }, { error, object })
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-chat-workspace-${randomUUID()}`
    : `/tmp/hh-chat-workspace-${randomUUID()}.sock`
  const hub = await HubChannel.own(endpoint, config.nativeExecutable)
  let server: ChatWorkspaceServer<HostEvent | ReadonlyFolderEvent> | undefined
  let registry: ReturnType<typeof createLibraryRegistry> | undefined
  let inbox: ReturnType<typeof createTerminalDeltaInbox> | undefined
  let mcp: Awaited<ReturnType<typeof createMcpManager>> | undefined
  let host: ChatWorkspaceHost | undefined
  let eventJournal: ReturnType<typeof openBackendEventJournal> | undefined
  let closing = false
  let active = true
  // The native/MCP owners can emit during bootstrap, before HTTP listens.
  // Persist those events exactly once; never silently drop them while server
  // is undefined. Once HTTP is ready it becomes the sole append/broadcast owner.
  const emit = (event: HostEvent) => {
    if (closing) return
    if (server) server.emit(event)
    else eventJournal?.append(event)
  }
  const emitReadonlyFolder = (event: ReadonlyFolderEvent) => {
    if (closing) return
    if (server) server.emit(event)
    else eventJournal?.append(event)
  }
  const report = (cause: unknown) => {
    const issue = normalize_error(cause, { source: "chat_workspace", operation: "runtime" })
    emit({ type: "error", error: issue })
    process.stderr.write(`${JSON.stringify(issue)}\n`)
  }
  const close = async () => {
    if (closing) return
    closing = true
    const causes = []
    for (const shutdown of [
      () => server?.close(), () => host?.close(), () => mcp?.close(),
      () => inbox?.close(), () => { registry?.close() },
      () => { eventJournal?.close() },
    ]) {
      try { await shutdown() } catch (cause) {
        causes.push(normalize_error(cause, { source: "chat_workspace", operation: "cleanup" }))
      }
    }
    hub.close()
    if (causes.length) report({ source: "chat_workspace", operation: "cleanup",
      type: "dependency_error", message: "Chat Workspace cleanup failed", data: [], causes })
  }
  try {
    // Must open before any Backend HTTP/SSE events. Reusing the same durable
    // epoch/root across restart allows the Gateway to reconcile its cursor.
    eventJournal = openBackendEventJournal(config.databaseRoot, { openSequenceJournal })
    // Direct libraries: no Plugin Service or Loader. Actual native/PTY peers
    // retain the required inter-process Message Hub transport.
    registry = createLibraryRegistry()
    const terminalHub = await HubChannel.connect(endpoint, config.nativeExecutable)
    inbox = createTerminalDeltaInbox(terminalHub, { onError: cause => emit({ type: "error", error:
      normalize_error(cause, { source: "chat_workspace", operation: "terminal_inbox" }) }) })
    await inbox.start()
    try {
      mcp = await createMcpManager({
        path: config.mcpConfigPath ?? resolve(root, "configs/mcp.toml"),
        endpoint, executable: config.nativeExecutable,
        onCatalog: (servers, revision) => emit({ type: "mcp_catalog", servers, revision }),
        onError: issue => emit({ type: "error", error: issue }),
      }, { startPeer: input => startMcpPeer({ ...input, connectHub: HubChannel.connect, wire: {
        encode: encodeWire, decode: decodeWire, object,
      } }) })
      void mcp.restore().catch(report)
    } catch (cause) {
      report(normalize_error(cause, { source: "chat_workspace", operation: "mcp_startup" }))
    }
    host = await createDesktopHost(config, registry, emit,
      { inbox, endpoint, address: inbox.address }, mcp, emitReadonlyFolder)
    server = await openChatWorkspaceServer(resolve(root, "plugins/chat-workspace/dist/desktop"),
      request => host!.request(request), {
        upload: (owner, source) => host!.uploadImage(owner, source),
        read: (owner, id) => host!.readImage(owner, id),
      }, { list: (conversationId, path) => host!.listExplorerDirectory(conversationId, path) }, host.fonts,
      process.env.HH_CHAT_REMOTE_LAN_IP
        ? { lanIp: process.env.HH_CHAT_REMOTE_LAN_IP, mobileAssets: resolve(root, "host/mobile/dist"),
          ...(process.env.HH_CHAT_REMOTE_PORT !== undefined ? { port: process.env.HH_CHAT_REMOTE_PORT } : {}) }
        : undefined, eventJournal, ownerToken)
    // The launcher consumes exactly one readiness descriptor. Diagnostic logs
    // and Session errors use stderr, never the stdout readiness channel.
    process.stdout.write(`${JSON.stringify({ type: "workspace_ready", url: server.url,
      ...(server.remoteUrl ? { remote_url: server.remoteUrl } : {}) })}\n`)
    await new Promise<void>(done => {
      const stop = () => { if (!active) return; active = false; done() }
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      process.once("SIGHUP", stop)
      if (process.env.HH_WORKSPACE_HOST_STDIN === "1") {
        process.stdin.once("end", stop)
        process.stdin.resume()
      }
    })
  } finally { await close() }
}

// Native MCP peer and its workspace lifecycle share one process owner.
export type { McpPeer } from "./native_mcp_peer.contract.js";
type PeerHubConnection = {
  register(address: string): Promise<string>
  receive(handle: string): Promise<{ kind: "data" | "receipt"; status: string;
    message_id: string; payload: Uint8Array }>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  close(): void
}
export async function startMcpPeer(input: { endpoint: string; executable: string; hubExecutable?: string;
  arguments?: string[]; onEvent(event: Record<string, unknown>): void; onError(error: HHError): void;
  connectHub(endpoint: string, executable: string): Promise<PeerHubConnection>
  wire: {
    encode(value: unknown): Uint8Array
    decode(value: Uint8Array): unknown
    object(value: unknown): value is Record<string, unknown>
  } }): Promise<McpPeer> {
  const { encode: encodeWire, decode: decodeWire, object } = input.wire
  const identity = randomUUID(), address = `mcp.${identity}.commands`, events = `mcp.${identity}.events`
  const hub = await input.connectHub(input.endpoint, input.hubExecutable ?? input.executable)
  let handle: string
  try { handle = await hub.register(events) } catch (cause) { hub.close(); throw cause }
  let closing = false, diagnostics = "", sequence = 0, serviceExited = false
  let terminalError: HHError | undefined
  let readyResolve!: () => void, readyReject!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>()
  const fail = (cause: unknown) => {
    const error = normalize_error(cause, { source: "desktop_mcp", operation: "service" })
    terminalError ??= error
    readyReject(error)
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
    if (!closing) input.onError(error)
  }
  const reader = (async () => {
    for (;;) {
      const packet = await hub.receive(handle)
      if (packet.kind === "receipt") {
        if (packet.status !== "accepted" && packet.status !== "delivered") fail(mcpError("delivery", "MCP Hub delivery failed", [{ status: packet.status, message_id: packet.message_id }]))
        continue
      }
      const decoded = decodeWire(packet.payload)
      if (!object(decoded) || decoded.version !== 1) throw mcpError("receive", "Invalid MCP Hub envelope")
      if (object(decoded.event)) {
        if (decoded.event.type === "ready") readyResolve()
        else input.onEvent(decoded.event)
        continue
      }
      if (typeof decoded.id !== "string" || !object(decoded.result)) throw mcpError("receive", "Invalid MCP result envelope")
      const result = decoded.result, waiter = pending.get(decoded.id)
      if (!(result.error === null || result.value === null && is_hh_error(result.error)) || !("value" in result))
        throw mcpError("receive", "MCP Result lost its original value/error contract", [decoded])
      if (waiter) {
        pending.delete(decoded.id)
        if (result.error === null) waiter.resolve(result.value)
        else waiter.reject(result.error)
      }
    }
  })().catch(cause => { if (!closing) fail(cause) })
  const child = spawn(input.executable, [...(input.arguments ?? ["--", "mcp_client_runtime"]),
    input.endpoint, address, events, identity, "2"],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] })
  child.stderr?.on("data", (data: Buffer) => { diagnostics = (diagnostics + data.toString()).slice(-65536) })
  const exited = new Promise<void>(resolve => {
    child.once("error", cause => { serviceExited = true; fail(cause); resolve() })
    child.once("close", (code, signal) => {
      serviceExited = true
      if (!closing) {
        const causes: HHError[] = []
        for (const line of diagnostics.split(/\r?\n/)) {
          try { const value: unknown = JSON.parse(line); if (is_hh_error(value)) causes.push(value) } catch { /* plain diagnostic text is retained below */ }
        }
        fail({ ...mcpError("service_exit", "Native MCP service exited", [{ code, signal, diagnostics }]), causes })
        input.onEvent({ type: "closed" })
      }
      resolve()
    })
  })
  // Guard only native service bootstrap. This is not an MCP tool-response deadline.
  const startup = setTimeout(() => fail(mcpError("startup", "Native MCP service did not report ready")), 15000)
  try { await ready }
  catch (cause) {
    closing = true
    // No commands are sent before ready; only this owned, uninitialized
    // service process can be stopped here (it owns no external connections).
    if (child.exitCode === null) child.kill()
    hub.close(); await Promise.all([reader, exited]); throw cause
  } finally { clearTimeout(startup) }
  const request = async (method: string, fields: Record<string, unknown> = {}): Promise<unknown> => {
    if (terminalError) throw terminalError
    const id = `${identity}.${++sequence}`
    const result = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject })
    })
    try { await hub.send(address, encodeWire({ version: 1, id, method, reply_address: events, ...fields }), events) }
    catch (cause) { const waiter = pending.get(id); if (waiter) { pending.delete(id); waiter.reject(cause) } }
    return result
  }
  return { route: { endpoint: input.endpoint, address }, request,
    async close() {
      if (closing) return
      closing = true
      try {
        if (!serviceExited) {
          if (terminalError) {
            await hub.send(address, encodeWire({ version: 1, id: `${identity}.shutdown`, method: "shutdown", reply_address: events }), events)
            await exited
            throw terminalError
          }
          await request("shutdown"); await exited
        }
      }
      finally {
        closing = true; hub.close(); await reader
        for (const waiter of pending.values()) waiter.reject(mcpError("close", "MCP service closed"))
        pending.clear()
      }
    },
  }
}

// The workspace process composes its own library registry with its owners.
/** The Chat Workspace owns composition. Libraries never discover peers, import
 * one another, or participate in the Plugin Loader's manifest lifecycle.
 */
type LibraryResult<T> = { value: T; error: null } | { value: null; error: HHError }
type LibraryHandle = { invoke(name: string, input: Record<string, unknown>): Promise<LibraryResult<unknown>> }
type Port = (name: string, input: Record<string, unknown>) => Promise<LibraryResult<unknown>>
type Lane = "database" | "stream" | "control"
type Pending = {
  requestId: string; operation: string
  call: () => Promise<LibraryResult<unknown>>
  finish: (result: LibraryResult<unknown>) => void
}
const capacities: Record<Lane, { active: number; queued: number }> = {
  database: { active: 16, queued: 512 },
  stream: { active: 64, queued: 128 },
  control: { active: 8, queued: 64 },
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const failure = (operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): LibraryResult<never> =>
  ({ value: null, error: { source: "chat_workspace_libraries", operation, type, message, data, causes } })

export type LibraryRegistry = {
  resolve(capability: string): Promise<LibraryResult<LibraryHandle>>
  close(): void
  stats(): Record<Lane, { active: number; queued: number }>
}

/**
 * Direct library handles with a bounded *in-process* request scheduler.
 * No Plugin Service, Hub RPC, manifest, Loader, or dynamic capability scan.
 * Each completed request carries the originating library's six-field error.
 */
export function createLibraryRegistry(): LibraryRegistry {
  // SQLite's native query APIs can be synchronous. Running them on this
  // backend's event loop would freeze the Session command/event loop when a
  // database stalls. This dedicated I/O worker is a *service*, not another
  // conversation timeline RAM buffer (the four session_row_ram workers remain
  // the only authoritative row owners).
  const databaseWorker = new Worker(new URL(import.meta.url.endsWith(".ts")
    ? "./database_service.worker.public.ts" : "./database_service.worker.mjs", import.meta.url))
  let nextDatabaseRequestId = 0
  const databasePending = new Map<number, (result: LibraryResult<unknown>) => void>()
  let databaseFailure: HHError | null = null
  const databaseUnavailable = (reason: unknown, operation: string): HHError => ({
    source: "chat_workspace_libraries", operation, type: "dependency_error",
    message: "Conversation Store worker is unavailable", data: [],
    causes: [normalize_error(reason, { source: "database", operation })],
  })
  const stopDatabase = (reason: unknown) => {
    if (databaseFailure !== null) return
    databaseFailure = databaseUnavailable(reason, "database_worker")
    for (const finish of databasePending.values()) finish({ value: null, error: databaseFailure })
    databasePending.clear()
  }
  databaseWorker.on("message", (message: unknown) => {
    if (!record(message) || typeof message.id !== "number"
      || !Number.isSafeInteger(message.id)) {
      stopDatabase({ source: "database", operation: "worker_message", type: "protocol_error",
        message: "Invalid Conversation Store response identity", data: [], causes: [] })
      return
    }
    const finish = databasePending.get(message.id)
    if (!finish) {
      if (!closed) stopDatabase({ source: "database", operation: "worker_message", type: "protocol_error",
        message: "Uncorrelated Conversation Store response", data: [{ id: message.id }], causes: [] })
      return
    }
    databasePending.delete(message.id)
    const result = message.result
    if (!record(result) || !("value" in result) || !("error" in result)
      || result.error !== null && !record(result.error)) {
      const issue = { source: "database", operation: "worker_message", type: "protocol_error",
        message: "Invalid Conversation Store Result envelope", data: [{ id: message.id }], causes: [] }
      finish({ value: null, error: issue })
      stopDatabase(issue)
      return
    }
    finish(result as LibraryResult<unknown>)
  })
  databaseWorker.on("error", stopDatabase)
  databaseWorker.on("exit", code => stopDatabase({ source: "database", operation: "worker_exit",
    type: "process_error", message: `Conversation Store worker exited with code ${code}`,
    data: [{ exit_code: code }], causes: [] }))
  const invokeDatabase = (operation: string, input: Record<string, unknown>): Promise<LibraryResult<unknown>> => {
    if (databaseFailure !== null) return Promise.resolve({ value: null, error: databaseFailure })
    const id = ++nextDatabaseRequestId
    return new Promise(resolve => {
      databasePending.set(id, resolve)
      try { databaseWorker.postMessage({ id, operation, input }) }
      catch (cause) { databasePending.delete(id); resolve({ value: null, error: databaseUnavailable(cause, operation) }) }
    })
  }
  const operations = new Set<string>(Object.values(STORE_OPERATIONS))
  const ports: Record<string, Port> = {
    "database.events": (name, input) => {
      if (!operations.has(name))
        return Promise.resolve(failure(name, "validation_error", "Unsupported Conversation Store operation", [{ name }]))
      return invokeDatabase(name, input)
    },
    "session.runtime": (name, input) => invokeSessionRuntime(name, input),
    "session.model": (name, input) => invokeSessionModel(name, input),
  }
  const pending: Record<Lane, Pending[]> = { database: [], stream: [], control: [] }
  const active: Record<Lane, number> = { database: 0, stream: 0, control: 0 }
  let closed = false
  const shutdown = () => failure("invoke", "state_error", "Chat Workspace library registry is closed")

  const pump = (lane: Lane) => {
    const queue = pending[lane]
    const limit = capacities[lane].active
    while (active[lane] < limit && queue.length > 0) {
      if (closed) break
      const work = queue.shift()!
      active[lane]++
      // Never invoke a library synchronously inside a Renderer callback.
      void Promise.resolve().then(work.call).then(
        result => {
          active[lane]--
          work.finish(result)
          pump(lane)
          return undefined
        },
        cause => {
          active[lane]--
          work.finish(failure(work.operation, "dependency_error", "Library invocation threw",
            [{ request_id: work.requestId, operation: work.operation }],
            [normalize_error(cause, { source: "chat_workspace_libraries", operation: work.operation })]))
          pump(lane)
          return undefined
        },
      )
    }
  }
  const submit = (lane: Lane, operation: string, call: Pending["call"]): Promise<LibraryResult<unknown>> => {
    if (closed) return Promise.resolve(shutdown())
    const requestId = randomUUID()
    const queue = pending[lane]
    const capacity = capacities[lane]
    if (queue.length + active[lane] >= capacity.active + capacity.queued)
      return Promise.resolve(failure(operation, "buffer_full", "Library request buffer reached capacity",
        [{ request_id: requestId, lane, operation }]))
    return new Promise(resolve => {
      queue.push({ requestId, operation, call, finish: resolve })
      pump(lane)
    })
  }
  return {
    async resolve(capability: string) {
      if (closed) return shutdown()
      const port = Object.hasOwn(ports, capability) ? ports[capability] : undefined
      if (!port) return failure("resolve", "dependency_error", "Unknown library capability", [{ capability }])
      const handle: LibraryHandle = {
        invoke(name, input) {
          if (!record(input) || typeof name !== "string" || !name)
            return Promise.resolve(failure("invoke", "validation_error", "Invalid library request", [{ capability, name }]))
          const lane: Lane = capability === "database.events" ? "database"
            : name === "stream_event" ? "stream" : "control"
          return submit(lane, name, () => port(name, input))
        },
      }
      return { value: handle, error: null }
    },
    close() {
      if (closed) return
      closed = true
      stopDatabase({ source: "database", operation: "close", type: "state_error",
        message: "Conversation Store service is closed", data: [], causes: [] })
      void databaseWorker.terminate()
      for (const lane of Object.keys(pending) as Lane[])
        for (const request of pending[lane].splice(0)) request.finish(shutdown())
    },
    stats() {
      return {
        database: { active: active.database, queued: pending.database.length },
        stream: { active: active.stream, queued: pending.stream.length },
        control: { active: active.control, queued: pending.control.length },
      }
    },
  }
}
