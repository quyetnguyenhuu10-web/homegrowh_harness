/** Chat Workspace's independently runnable native Tool Dispatcher owner.
 * Root Backend transports approved calls and original tool results over its
 * authenticated HTTP API; Session never starts a dispatcher worker. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFile, realpath, stat } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import { dirname, isAbsolute, parse as parsePath, resolve } from "node:path"
import { parse } from "smol-toml"
import { is_hh_error, normalize_error } from "@hh/error-contract"

type JsonObject = Record<string, unknown>
type ProviderTool = { id: string; function: { name: string; arguments: string }; [name: string]: unknown }
type ToolReply = {
  tool_call: ProviderTool
  result_message: { role: "tool"; tool_call_id: string; content: unknown; [key: string]: unknown }
}
type ToolJob = {
  id: string
  conversationId: string
  sendId: string
  turnId: string
  toolIndex: string
  toolCall: ProviderTool
  trustedUnsandboxed: boolean
  approvedChildren: number[]
  approvedWritePaths: string[]
  hostOutcome?: { value: unknown; error: ErrorShape | null }
}
type CloseJob = { kind: "close"; id: string; conversationId: string; sendId: string }
type StartJob = { kind: "start"; id: string; conversationId: string; sendId: string }
type Job = ToolJob | CloseJob | StartJob
type ErrorShape = {
  source: string; operation: string; type: string; message: string; data: unknown[]; causes: ErrorShape[]
}
const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const issue = (operation: string, message: string, data: unknown[] = []): ErrorShape =>
  ({ source: "chat_workspace", operation, type: "validation_error", message, data, causes: [] })
const nativeFailure = (operation: string, type: string, message: string,
  data: unknown[] = []): ErrorShape =>
  ({ source: "chat_workspace", operation, type, message, data, causes: [] })
const originalError = (cause: unknown): ErrorShape => {
  if (is_hh_error(cause)) return cause
  return normalize_error(cause, { source: "chat_workspace", operation: "tool_dispatch" })
}
const protocolError = (message: string, data: unknown[] = []): ErrorShape =>
  ({ source: "chat_workspace", operation: "tool_dispatch_jsonl", type: "protocol_error",
    message, data, causes: [] })
const json = (value: unknown): string => JSON.stringify(value)
const safeText = (value: unknown): value is string => typeof value === "string" && !!value && !value.includes("\0")
/** Required presentation metadata for new Execute calls only. Legacy DB
 * snapshots are projected read-only and never dispatched through this check. */
const validExecuteArgs = (args: unknown): args is JsonObject & { statusMessage: string; calls: unknown[] } =>
  object(args) && Object.keys(args).length === 2 && safeText(args.statusMessage)
  && args.statusMessage.trim().length > 0 && args.statusMessage.length <= 500
  && Array.isArray(args.calls) && args.calls.length >= 1 && args.calls.length <= 64
const sessionKey = (job: { conversationId: string; sendId: string }) =>
  JSON.stringify([job.conversationId, job.sendId])
const routing = (job: ToolJob) => ({
  conversation_id: job.conversationId, send_id: job.sendId,
  turn_id: job.turnId, tool_index: job.toolIndex, tool_call_id: job.toolCall.id,
})
const hostOnlyTools = new Set(["ExtensionDeploy", "ExtensionList", "ExtensionOpen",
  "SendMessage", "ListConversations"])
/** Identical FNV-1a 64-bit alias construction to the native MCP catalog. */
const nativeAlias = (server: string, name: string): string => {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(server + "\0" + name))
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  const prefix = "mcp_" + hash.toString(16).padStart(16, "0") + "_"
  let suffix = ""
  for (const byte of new TextEncoder().encode(name)) {
    if (prefix.length + suffix.length >= 64) break
    suffix += byte < 128 && (byte >= 48 && byte <= 57 || byte >= 65 && byte <= 90
      || byte >= 97 && byte <= 122 || byte === 95 || byte === 45)
      ? String.fromCharCode(byte) : "_"
  }
  return prefix + suffix
}

export function exactRootEndpoint(raw: string): URL {
  let url: URL
  try { url = new URL(raw) }
  catch { throw issue("tool_dispatch_http", "An explicit Root Backend URL is required") }
  const local = url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port
  const remote = url.protocol === "https:" && !!url.hostname
  if (!(local || remote) || url.username || url.password || url.search || url.hash
    || !["/", "/index.html"].includes(url.pathname))
    throw issue("tool_dispatch_http", "Root Backend requires an explicit loopback HTTP or HTTPS endpoint")
  return new URL("api", url.pathname.endsWith("/") ? url : new URL("./", url))
}

type NativeLauncher = (path: string, args: readonly string[], cwd: string) => ChildProcessWithoutNullStreams

/** Dedicated resident native process; one executable per active Send. Its
 * stdout JSONL is parsed by correlation ID. No tool result content conversion
 * is performed: the exact parsed result object travels back over HTTP. */
export class NativeToolResident {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<string, { resolve(value: unknown): void; reject(cause: unknown): void }>()
  private ready: { resolve(): void; reject(cause: unknown): void } | null = null
  private readonly initialized: Promise<void>
  private readonly exited: Promise<void>
  private buffered = Buffer.alloc(0)
  private stopped = false
  private readonly events: JsonObject[] = []
  private readonly startupTimer: ReturnType<typeof setTimeout>

  constructor(path: string, args: readonly string[], cwd: string, init: JsonObject,
    launch: NativeLauncher = (file, argv, folder) =>
      spawn(file, [...argv], { cwd: folder, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }),
    startupTimeoutMs = 30_000, shutdownSignal?: AbortSignal) {
    this.child = launch(path, args, cwd)
    this.exited = new Promise<void>(resolveExit => { this.child.once("close", () => resolveExit()) })
    this.child.stdout.on("data", (chunk: Buffer) => {
      try { this.receive(Buffer.from(chunk)) }
      catch (cause) { this.stop({ ...protocolError("Native Tool Dispatcher JSONL reader failed"),
        causes: [originalError(cause)] }) }
    })
    this.child.stderr.on("data", () => { /* No stdout protocol content may be recovered from stderr. */ })
    this.initialized = new Promise<void>((resolveReady, rejectReady) => {
      this.ready = { resolve: resolveReady, reject: rejectReady }
    })
    this.startupTimer = setTimeout(() => this.stop(nativeFailure("tool_dispatch_init", "timeout_error",
      "Native Tool Dispatcher did not acknowledge init", [{ timeout_ms: startupTimeoutMs }])),
    startupTimeoutMs)
    void this.initialized.then(() => clearTimeout(this.startupTimer),
      () => clearTimeout(this.startupTimer))
    this.child.stdin.on("error", cause => this.stop(originalError(cause)))
    this.child.once("error", cause => this.stop(originalError(cause)))
    this.child.once("exit", (code, signal) => this.stop(nativeFailure("tool_dispatch_native", "process_exit",
      "Tool Dispatcher process closed", [{ code, signal }])))
    if (shutdownSignal) {
      const cancel = () => this.stop(nativeFailure("tool_dispatch_init", "cancelled",
        "Native Tool Dispatcher cancelled"))
      if (shutdownSignal.aborted) cancel()
      else {
        shutdownSignal.addEventListener("abort", cancel, { once: true })
        void this.exited.then(() => shutdownSignal.removeEventListener("abort", cancel))
      }
    }
    try { this.send({ version: 1, operation: "init", ...init }) }
    catch (cause) { this.stop(originalError(cause)) }
  }

  private send(packet: JsonObject): void {
    if (this.stopped || !this.child.stdin.writable)
      throw issue("tool_dispatch_native", "Tool Dispatcher native pipe is closed")
    this.child.stdin.write(json(packet) + "\n")
  }
  private receive(chunk: Buffer): void {
    if (this.stopped) return
    this.buffered = Buffer.concat([this.buffered, chunk])
    if (this.buffered.length > 64 * 1024 * 1024) {
      this.stop(protocolError("Native dispatcher JSONL frame exceeds 64 MiB",
        [{ buffered_bytes: this.buffered.length }]))
      return
    }
    for (;;) {
      const end = this.buffered.indexOf(10)
      if (end < 0) break
      const line = this.buffered.subarray(0, end)
      this.buffered = this.buffered.subarray(end + 1)
      let packet: unknown
      try { packet = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) }
      catch (cause) {
        this.stop({ ...protocolError("Malformed UTF-8/JSON from native Tool Dispatcher"),
          causes: [originalError(cause)] })
        return
      }
      if (!object(packet) || packet.version !== 1) {
        this.stop(protocolError("Native Tool Dispatcher returned an invalid protocol version"))
        return
      }
      if (packet.operation === "event") {
        if (!object(packet.event) || typeof packet.event.package !== "string"
          || typeof packet.event.type !== "string" || !Array.isArray(packet.event.references)) {
          this.stop(protocolError("Native Tool Dispatcher returned an invalid event"))
          return
        }
        this.events.push(packet.event)
        continue
      }
      if (packet.operation === "ready" && this.ready) {
        if (packet.error === null) this.ready.resolve()
        else if (is_hh_error(packet.error)) {
          this.ready.reject(packet.error)
          this.stop(packet.error)
        } else {
          this.stop(protocolError("Native Tool Dispatcher returned an invalid init error"))
        }
        this.ready = null
        continue
      }
      const waiter = typeof packet.id === "string" ? this.pending.get(packet.id) : undefined
      if (!waiter) {
        this.stop(protocolError("Unrecognized native Tool Dispatcher response ID",
          [{ id: packet.id ?? null, operation: packet.operation ?? null }]))
        return
      }
      this.pending.delete(packet.id as string)
      if (packet.error === null) waiter.resolve(Object.hasOwn(packet, "result") ? packet.result : packet)
      else if (is_hh_error(packet.error)) waiter.reject(packet.error)
      else {
        const failure = protocolError("Native Tool Dispatcher returned an invalid six-field error")
        waiter.reject(failure)
        this.stop(failure)
        return
      }
    }
  }

  async transact(operation: string, fields: JsonObject): Promise<unknown> {
    await this.initialized
    if (this.stopped) throw issue("tool_dispatch_native", "Dispatcher process is closed")
    const id = randomUUID()
    return new Promise<unknown>((resolveResult, rejectResult) => {
      this.pending.set(id, { resolve: resolveResult, reject: rejectResult })
      try { this.send({ version: 1, operation, ...fields, id }) }
      catch (cause) { this.pending.delete(id); rejectResult(cause) }
    })
  }
  /** The process must acknowledge init before the first provider Request. */
  async readyForCalls(): Promise<void> { await this.initialized }
  async execute(call: ProviderTool, trustedUnsandboxed: boolean): Promise<ToolReply> {
    const response = await this.transact("execute", { call, trusted_unsandboxed: trustedUnsandboxed })
    if (!object(response) || !isDeepStrictEqual(response.tool_call, call)
      || !object(response.result_message) || response.result_message.role !== "tool"
      || response.result_message.tool_call_id !== call.id
      || !Object.hasOwn(response.result_message, "content"))
      throw issue("tool_dispatch_result", "Native dispatcher returned a changed tool call/result")
    return response as unknown as ToolReply
  }
  async mcp(request: JsonObject, route: { endpoint: string; address: string }): Promise<unknown> {
    const response = await this.transact("mcp", { request, mcp_endpoint: route.endpoint, mcp_address: route.address,
      timeout_ms: 4294967295 })
    // Native MCP transport uses the canonical {value,error} result as its
    // payload, independently of the enclosing JSONL response's error. The
    // caller gets the original value, never a silently successful envelope.
    if (!object(response) || !Object.hasOwn(response, "value")
      || !Object.hasOwn(response, "error")
      || response.error !== null && response.value !== null)
      throw issue("mcp", "Native MCP dispatcher returned an invalid value/error pair")
    if (response.error !== null) throw response.error
    return response.value
  }
  async reconfigure(policy: JsonObject): Promise<void> {
    const result = await this.transact("reconfigure", policy)
    if (!object(result) || result.operation !== "reconfigured")
      throw issue("tool_dispatch_native", "Dispatcher did not confirm reconfiguration")
  }
  /** Separate event envelopes are retained without touching the result. */
  takeEvents(): JsonObject[] { return this.events.splice(0) }
  async terminated(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([this.exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(nativeFailure("tool_dispatch_close", "timeout_error",
          "Native Tool Dispatcher did not exit after termination")), 1500)
      })])
    } finally { if (timer) clearTimeout(timer) }
  }
  async close(): Promise<void> {
    if (this.stopped) { await this.terminated(); return }
    let acknowledgmentTimer: ReturnType<typeof setTimeout> | undefined
    try {
      // A missing close acknowledgment must not pin the repository lease.
      await Promise.race([this.transact("close", {}), new Promise<never>((_, reject) =>
        { acknowledgmentTimer = setTimeout(() => reject(nativeFailure("tool_dispatch_close", "timeout_error",
          "Native Tool Dispatcher did not acknowledge close")), 1500) })])
      // Graceful close destroys native terminal/computer residents first.
      // The exit listener stops a pipe only after the native process exits.
      let graceTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([this.exited, new Promise<void>(resolveExit =>
          { graceTimer = setTimeout(resolveExit, 1500) })])
      } finally { if (graceTimer) clearTimeout(graceTimer) }
    } finally {
      if (acknowledgmentTimer) clearTimeout(acknowledgmentTimer)
      this.stop()
      await this.terminated()
    }
  }
  stop(cause: unknown = issue("tool_dispatch_native", "Native dispatcher stopped")): void {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.startupTimer)
    this.ready?.reject(cause)
    this.ready = null
    for (const waiter of this.pending.values())
      waiter.reject(cause)
    this.pending.clear()
    this.child.stdin.destroy()
    if (this.child.exitCode === null && !this.child.killed) this.child.kill()
  }
}

type SessionState = {
  resident?: NativeToolResident
  policy: JsonObject
  enabled: Set<string>
  queue: Promise<void>
  active: boolean
  closing: boolean
  release: () => Promise<void>
  mcpRoutes: Map<string, {
    serverId: string; serverName: string; generation: string; name: string
    definition: JsonObject
  }>
}

async function trustedLauncher(policy: JsonObject): Promise<{
  executable: string; args: string[]; runtimePath: string; cwd: string
}> {
  if (!safeText(policy.runtime_path) || !isAbsolute(policy.runtime_path)
    || !safeText(policy.workspace_path) || !isAbsolute(policy.workspace_path))
    throw issue("tool_dispatch_native", "Trusted absolute runtime and workspace paths are required")
  const runtimePath = resolve(policy.runtime_path)
  const document = parse(await readFile(runtimePath, "utf8"))
  const runtime = document.runtime
  const specification = object(runtime) ? runtime.tool_dispatcher_executable : undefined
  if (!object(specification) || !safeText(specification.path)
    || !Array.isArray(specification.arguments)
    || !specification.arguments.every(arg => typeof arg === "string" && !arg.includes("\0")))
    throw issue("tool_dispatch_native", "Runtime lacks an explicit native Tool Dispatcher executable")
  return { executable: resolve(dirname(runtimePath), specification.path),
    args: [...specification.arguments] as string[], runtimePath, cwd: resolve(policy.workspace_path) }
}
const rawResult = (call: ProviderTool, content: unknown): ToolReply =>
  ({ tool_call: call, result_message: { role: "tool", tool_call_id: call.id, content: json(content) } })
/** Original JSON fields of e07b446 ToolCallHandler::timeout_tool_result.
 * The existing Tool Status DSL recognizes the native results[ok=false]
 * envelope; status:error alone is treated as ordinary successful domain data. */
const timeoutResultContent = (call: ProviderTool, failure: ErrorShape): JsonObject => ({
  version: 1, tool: null, call_id: call.id,
  results: [{ ok: false, value: null, error: failure }],
})
const failedResult = (call: ProviderTool, failure: ErrorShape): ToolReply =>
  rawResult(call, timeoutResultContent(call, failure))

/** e07b446 approve_tool.execute.support_public.cpp result_content/to_record.
 * The original native message is still published unmodified to Tool Status;
 * only the provider Execute aggregate gets a decoded, structured child value. */
const resultContent = (handled: ToolReply): unknown => {
  const content = handled.result_message.content
  if (typeof content !== "string") return content
  try { return JSON.parse(content) }
  catch { return content }
}
const executeRecord = (id: string, tool: string, handled: ToolReply, images: JsonObject[]) => {
  let content = resultContent(handled)
  if (Array.isArray(content))
    content = content.map(part => {
      if (!object(part) || part.type !== "input_image") return part
      images.push(part)
      return { type: "input_image", attached: true }
    })
  let error: unknown = null
  if (object(content) && content.status === "error"
    && Object.hasOwn(content, "error")) {
    error = content.error
    content = null
  } else if (object(content) && Array.isArray(content.results)) {
    for (const result of content.results) {
      if (object(result) && result.ok === false && Object.hasOwn(result, "error")
        && result.error !== null) {
        error = result.error
        break
      }
    }
  }
  return { id, tool, value: content, error }
}

/** Executes only trusted Root-issued ready calls. Missing/invalid operations
 * produce an explicit paired error, never an invented success result. */
export function createWorkspaceToolDispatcher(options: {
  launch?: NativeLauncher
  onEvent?: (event: JsonObject, job: ToolJob) => Promise<void>
  shutdownSignal?: AbortSignal
  /** Test override; production starts fail closed after thirty seconds. */
  startupTimeoutMs?: number
  /** Chat Workspace resolves rights from its own repository metadata. */
  resolvePolicy?: (conversationId: string, sendId: string) =>
    Promise<{ policy: JsonObject; release(): Promise<void> }>
} = {}) {
  const sessions = new Map<string, SessionState>()
  const preparing = new Map<string, { cancelled: boolean; worker?: NativeToolResident }>()
  const publishEvent = async (event: JsonObject, job: ToolJob) => {
    if (!options.onEvent) return
    // The event is a separate native EventPort side channel. If its HTTP
    // submission fails, never replace the native tool result with that
    // transport failure; Root owns durable EventPort delivery and reporting.
    try { await options.onEvent(event, job) }
    catch (cause) {
      process.stderr.write(json({ source: "chat_workspace", operation: "tool_dispatch_event",
        error: originalError(cause) }) + "\n")
    }
  }
  const publishNativeEvents = async (worker: NativeToolResident, job: ToolJob) => {
    for (const event of worker.takeEvents()) await publishEvent(event, job)
  }
  const syncApprovedWritePaths = async (job: ToolJob, state: SessionState): Promise<void> => {
    const paths = job.approvedWritePaths
    if (!Array.isArray(paths) || paths.some(path => !safeText(path) || !isAbsolute(path))
      || new Set(paths).size !== paths.length)
      throw issue("tool_dispatch_policy", "Invalid trusted approved write paths")
    // A consent is valid for the remainder of its Send. Never revoke an
    // earlier confirmed grant merely because the next call contains fewer
    // newly confirmed paths (including Workspace-auto approvals).
    const oldPaths = Array.isArray(state.policy.write_paths)
      ? state.policy.write_paths.filter((path): path is string => typeof path === "string") : []
    const merged = [...new Set([...oldPaths, ...paths])]
    if (isDeepStrictEqual(oldPaths, merged)) return
    if (!state.resident) throw issue("tool_dispatch_policy", "Native policy resident is unavailable")
    const workspacePath = typeof state.policy.workspace_path === "string"
      ? state.policy.workspace_path : ""
    const same = (left: string, right: string) => process.platform === "win32"
      ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
      : resolve(left) === resolve(right)
    const unlockRoot = !!workspacePath && merged.some(path => same(path, workspacePath))
    const oldRules = Array.isArray(state.policy.filesystem_permissions)
      ? state.policy.filesystem_permissions : []
    const nextRules = oldRules.filter(rule => !object(rule) || typeof rule.path !== "string"
      || rule.access !== "read_only" || !merged.some(path => same(path, rule.path as string)))
    const updated: JsonObject = {
      network_access: state.policy.network_access,
      workspace_read_only: unlockRoot ? false : state.policy.workspace_read_only,
      host_loopback: state.policy.host_loopback,
      write_paths: merged,
      filesystem_permissions: nextRules,
      tool_definitions: state.policy.tool_definitions,
    }
    // Native validates and acknowledges all policy fields atomically. Keep the
    // previous policy if reconfigure rejects with an original six-field error.
    await state.resident.reconfigure(updated)
    state.policy.write_paths = merged
    state.policy.workspace_read_only = updated.workspace_read_only
    state.policy.filesystem_permissions = nextRules
  }
  const stateFor = (job: ToolJob) => {
    const key = sessionKey(job)
    const state = sessions.get(key)
    if (!state || !state.resident)
      throw issue("tool_dispatch", "Tool Dispatcher was not started before the model Request")
    return state
  }
  const resident = async (job: ToolJob, state: SessionState) => {
    if (!state.resident)
      throw issue("tool_dispatch", "Tool Dispatcher has no resident process")
    return state.resident
  }
  const execute = async (job: ToolJob, state: SessionState,
    call: ProviderTool, trustedUnsandboxed: boolean): Promise<ToolReply> => {
    const name = call.function.name
    // Extension actions can be staged only by the trusted Host control
    // handlers. Never execute a model-requested management tool through the
    // native tool runtime, even when an invalid Execute mixes child kinds.
    if (hostOnlyTools.has(name))
      return failedResult(call, issue("tool_dispatch", "Host-only extension control requires trusted approval"))
    const groups = object(state.policy.tool_groups) ? state.policy.tool_groups : {}
    const mcpRoute = typeof state.policy.mcp_endpoint === "string"
      && state.policy.mcp_endpoint && typeof state.policy.mcp_address === "string"
      && state.policy.mcp_address
      ? { endpoint: state.policy.mcp_endpoint, address: state.policy.mcp_address } : null
    const exchangeMcp = async (packet: JsonObject): Promise<unknown> => {
      if (!mcpRoute) throw issue("mcp", "No trusted MCP service route is configured")
      const worker = await resident(job, state)
      try { return await worker.mcp({ ...packet, conversation_id: job.conversationId }, mcpRoute) }
      finally { await publishNativeEvents(worker, job) }
    }
    let args: unknown
    try { args = JSON.parse(call.function.arguments) }
    catch { args = null }
    if (name === "ToolCatalog") {
      if (!object(args) || typeof args.action !== "string")
        return failedResult(call, issue("ToolCatalog", "ToolCatalog requires an action"))
      if (args.action === "list_native" && Object.keys(args).length === 1)
        return rawResult(call, { groups: Object.entries(groups).map(([group, definitions]) =>
          ({ group, available: true, definitions })) })
      if (args.action === "native" && Object.keys(args).length === 2
        && typeof args.group === "string" && Array.isArray(groups[args.group]))
        return rawResult(call, { status: "available", group: args.group, definitions: groups[args.group] })
      if (args.action === "list_mcp" && Object.keys(args).length === 1) {
        if (!mcpRoute) return rawResult(call, { servers: [] })
        return rawResult(call, await exchangeMcp({ method: "list" }))
      }
      if (args.action === "mcp" && Object.keys(args).length === 2) {
        if (!Array.isArray(args.servers) || !args.servers.length
          || args.servers.some(value => !safeText(value) || value.length > 160)
          || new Set(args.servers).size !== args.servers.length)
          return failedResult(call, issue("LoadMcp", "An explicit unique list of MCP server IDs is required"))
        const picked = args.servers as string[]
        const next = new Map(state.mcpRoutes)
        for (const serverId of picked) {
          const snapshot = await exchangeMcp({ method: "tools", server_id: serverId })
          if (!object(snapshot) || snapshot.server_id !== serverId
            || !safeText(snapshot.server_name) || !safeText(snapshot.generation)
            || !Array.isArray(snapshot.tools))
            return failedResult(call, issue("LoadMcp", "MCP server snapshot did not match selected server"))
          for (const [alias, route] of next)
            if (route.serverId === serverId) next.delete(alias)
          const names = new Set<string>()
          for (const tool of snapshot.tools) {
            if (!object(tool) || !safeText(tool.name) || !object(tool.inputSchema)
              || tool.description !== undefined && typeof tool.description !== "string"
              || names.has(tool.name))
              return failedResult(call, issue("LoadMcp", "MCP tool snapshot has invalid or duplicate schema"))
            names.add(tool.name)
            const alias = nativeAlias(serverId, tool.name)
            if (next.has(alias) || Array.isArray(state.policy.tool_definitions)
              && state.policy.tool_definitions.some(definition => object(definition)
                && object(definition.function) && definition.function.name === alias))
              return failedResult(call, issue("LoadMcp", "MCP tool alias collides with native catalog", [{ alias }]))
            next.set(alias, {
              serverId, serverName: snapshot.server_name, generation: snapshot.generation,
              name: tool.name,
              definition: { type: "function", function: {
                name: alias, description: "[MCP " + serverId + "] " +
                  (typeof tool.description === "string" ? tool.description : tool.name),
                parameters: tool.inputSchema,
              } },
            })
          }
        }
        state.mcpRoutes = next
        const selected = [...next].filter(([, route]) => picked.includes(route.serverId))
        return rawResult(call, { status: "loaded", servers: picked,
          tools: selected.map(([alias]) => alias),
          definitions: selected.map(([, route]) => route.definition) })
      }
      return failedResult(call, issue("ToolCatalog", "Unknown native tool catalog request"))
    }
    if (name === "LoadTool") {
      if (!object(args) || Object.keys(args).length !== 1
        || typeof args.group !== "string" || !Array.isArray(groups[args.group]))
        return failedResult(call, issue("LoadTool", "Unknown or invalid tool group"))
      const loaded = state.enabled.has(args.group)
      state.enabled.add(args.group)
      return rawResult(call, { status: loaded ? "already_loaded" : "loaded",
        group: args.group, definitions: groups[args.group] })
    }
    if (name === "RequestWorkspaceAccess") {
      const path = object(args) && typeof args.path === "string" ? args.path : ""
      if (state.policy.workspace_mode === "workspace_rw_auto" && safeText(path)
        && isAbsolute(path)) {
        // Auto is a persisted Chat Workspace permission, not an authority
        // supplied by the model. Native validates PSEC after canonicalization.
        try {
          const canonical = resolve(await realpath(path))
          if (canonical !== parsePath(canonical).root && (await stat(canonical)).isDirectory())
            await syncApprovedWritePaths({
              ...job, approvedWritePaths: [canonical],
            }, state)
        } catch (cause) {
          // Missing or forbidden paths stay denied; never return a fictitious
          // approval after a failed native reconfiguration.
          if (object(cause) && "source" in cause) throw cause
        }
      }
      const writePaths = Array.isArray(state.policy.write_paths) ? state.policy.write_paths : []
      const approved = path && writePaths.includes(path)
      return rawResult(call, { status: approved ? "approved" : "denied",
        access: approved ? "read_write" : "none", path,
        applies_to: approved ? "following_tools" : "none" })
    }
    if (name === "Execute") {
      if (!validExecuteArgs(args))
        return failedResult(call, issue("Execute", "Execute requires nonempty statusMessage and calls with 1..64 entries"))
      const used = new Set<string>()
      if (args.calls.some(entry => object(entry) && hostOnlyTools.has(String(entry.tool))))
        return failedResult(call, issue("Execute",
          "Extension controls must execute in a separate trusted Host-only batch"))
      const records: Array<{ id: string; tool: string; value: unknown; error: unknown }> = []
      const images: JsonObject[] = []
      const rawParts: string[] = []
      const publishChild = async (type: "tool_batch_snapshot" | "tool_batch_result",
        entry: { id: string; tool: string }, child: ProviderTool, result?: ToolReply) => {
        const route = state.mcpRoutes.get(entry.tool)
        const origin = route ? { origin: { kind: "mcp", server_id: route.serverId,
          server_name: route.serverName, generation: route.generation, tool_name: route.name } } : {}
        const payload = type === "tool_batch_snapshot"
          ? { turn_id: job.turnId, tool_index: job.toolIndex, ready: true,
            tool_call: child, batch_parent_call_id: call.id, batch_child_id: entry.id, ...origin }
          : { call_id: child.id, result: result?.result_message,
            batch_parent_call_id: call.id, batch_child_id: entry.id, ...origin }
        // Side-channel UI events carry the ORIGINAL result message; they are
        // not the model tool_result and cannot modify its contents.
        await publishEvent({
          package: "sessions_v2", level: "info", type, references: [], data: payload,
        }, job)
      }
      for (let i = 0; i < args.calls.length; i++) {
        const entry = args.calls[i]
        if (!object(entry) || Object.keys(entry).length !== 3 || !safeText(entry.id)
          || entry.id.length > 128 || used.has(entry.id) || !safeText(entry.tool)
          || !object(entry.data) || ["ToolCatalog", "Load", "Execute"].includes(entry.tool))
          return failedResult(call, issue("Execute", "Invalid or duplicate child call"))
        used.add(entry.id)
        const child: ProviderTool = {
          id: call.id + "/child/" + i, type: "function",
          function: { name: entry.tool, arguments: json(entry.data) },
        }
        if (entry.tool === "RequestWorkspaceAccess" && args.calls.length !== 1)
          return failedResult(call, issue("Execute", "Workspace access must be a separate Execute"))
        const allowed = Array.isArray(state.policy.tool_definitions)
          && state.policy.tool_definitions.some(definition => object(definition)
            && object(definition.function) && definition.function.name === entry.tool)
        if (!allowed && entry.tool !== "RequestWorkspaceAccess" && !state.mcpRoutes.has(entry.tool))
          return failedResult(call, issue("Execute", "Tool is absent from trusted native catalog", [{ tool: entry.tool }]))
        await publishChild("tool_batch_snapshot", entry as { id: string; tool: string }, child)
        if (entry.tool === "TerminalRun" && entry.data.sandbox === false
          && !job.approvedChildren.includes(i)) {
          const denied = failedResult(child, {
            source: "sessions_v2", operation: "terminal_unsandboxed",
            type: "permission_denied",
            message: "TerminalRun sandbox:false requires explicit trusted user approval",
            data: [{ childIndex: i }], causes: [],
          })
          records.push(executeRecord(entry.id, entry.tool, denied, images))
          await publishChild("tool_batch_result", entry as { id: string; tool: string }, child, denied)
          rawParts.push("[" + entry.id + "] " + entry.tool + "\n" +
            String(denied.result_message.content))
          continue
        }
        const handled = await execute(job, state, child, job.approvedChildren.includes(i))
        await publishChild("tool_batch_result", entry as { id: string; tool: string }, child, handled)
        const raw = handled.result_message.content
        // Keep the child dispatcher result EXACTLY as returned, even if the
        // provider-facing batch envelope needs to serialize its child list.
        records.push(executeRecord(entry.id, entry.tool, handled, images))
        rawParts.push("[" + entry.id + "] " + entry.tool + "\n" +
          (typeof raw === "string" ? raw : json(raw)))
      }
      const envelope = { results: records, modelText: rawParts.join("\n\n") }
      // e07b446 appends the unmodified input_image parts to the provider's
      // Execute reply; it substitutes only a marker in the aggregate record.
      if (!images.length) return rawResult(call, envelope)
      return { tool_call: call, result_message: {
        role: "tool", tool_call_id: call.id,
        content: [{ type: "input_text", text: json(envelope) }, ...images],
      } }
    }
    const selectedMcp = state.mcpRoutes.get(name)
    if (selectedMcp) {
      if (!object(args))
        return failedResult(call, issue("mcp", "MCP tool arguments must be an object"))
      return rawResult(call, await exchangeMcp({ method: "call",
        server_id: selectedMcp.serverId, generation: selectedMcp.generation,
        name: selectedMcp.name, arguments: args }))
    }
    const worker = await resident(job, state)
    try { return await worker.execute(call, trustedUnsandboxed) }
    finally { await publishNativeEvents(worker, job) }
  }
  const executeHostOutcome = async (job: ToolJob): Promise<ToolReply> => {
    const envelope = job.hostOutcome
    if (!envelope || !object(envelope) || !Object.hasOwn(envelope, "value")
      || !Object.hasOwn(envelope, "error") || envelope.error !== null
      && !is_hh_error(envelope.error))
      throw issue("tool_dispatch", "Invalid trusted Host-only result")
    const call = job.toolCall
    const name = call.function.name
    const isDeniedTerminal = name === "TerminalRun" && envelope.value === null
      && envelope.error?.operation === "terminal_unsandboxed"
      && envelope.error.type === "permission_denied" && job.trustedUnsandboxed === false
    if (!hostOnlyTools.has(name) && name !== "Execute" && !isDeniedTerminal)
      throw issue("tool_dispatch", "Host-only receipt cannot replace a native Tool Dispatcher execution")
    if (name === "Execute") {
      let args: unknown
      try { args = JSON.parse(call.function.arguments) } catch { /* rejected below */ }
      if (!validExecuteArgs(args)
        || !args.calls.every(item => object(item) && safeText(item.id)
          && hostOnlyTools.has(String(item.tool)) && object(item.data)))
        throw issue("Execute", "Only a trusted extension-only batch may supply a Host result")
      if (envelope.error === null) {
        const value = envelope.value
        if (!object(value) || !Array.isArray(value.results)
          || value.results.length !== args.calls.length)
          throw issue("Execute", "Host batch result does not match its original provider children")
        for (let index = 0; index < args.calls.length; index++) {
          const item = args.calls[index] as { id: string; tool: string; data: JsonObject }
          const record = value.results[index]
          if (!object(record) || record.id !== item.id || !Object.hasOwn(record, "value")
            || !Object.hasOwn(record, "error")
            || record.error !== null && !is_hh_error(record.error))
            throw issue("Execute", "Host batch child changed its original identity or result")
          const child: ProviderTool = { id: call.id + "/child/" + index, type: "function",
            function: { name: item.tool, arguments: json(item.data) } }
          const batch = { batch_parent_call_id: call.id, batch_child_id: item.id }
          await publishEvent({ package: "sessions_v2", level: "info",
            type: "tool_batch_snapshot", references: [], data: {
              turn_id: job.turnId, tool_index: job.toolIndex, ready: true,
              tool_call: child, ...batch,
            } }, job)
          const childContent = record.error === null ? json(record.value)
            : failedResult(child, record.error).result_message.content
          await publishEvent({ package: "sessions_v2", level: "info",
            type: "tool_batch_result", references: [], data: {
              call_id: child.id, result: {
                role: "tool", tool_call_id: child.id, content: childContent,
              }, ...batch,
            } }, job)
        }
      }
    }
    if (envelope.error !== null) throw envelope.error
    const content = json(envelope.value)
    if (typeof content !== "string")
      throw issue("tool_dispatch", "Trusted Host result has no serializable original content")
    return { tool_call: call, result_message: {
      role: "tool", tool_call_id: call.id, content,
    } }
  }
  return {
    async prepare(job: StartJob): Promise<void> {
      if (!safeText(job.conversationId) || !safeText(job.sendId))
        throw issue("tool_dispatch_start", "Invalid pre-model resident identity")
      const key = sessionKey(job)
      if (sessions.has(key) || preparing.has(key))
        throw issue("tool_dispatch_start", "A dispatcher resident already exists for this Send")
      if (!options.resolvePolicy)
        throw issue("tool_dispatch_start", "Chat Workspace policy resolver is unavailable")
      const attempt: { cancelled: boolean; worker?: NativeToolResident } = { cancelled: false }
      preparing.set(key, attempt)
      let owner: Awaited<ReturnType<NonNullable<typeof options.resolvePolicy>>> | undefined
      try {
        owner = await options.resolvePolicy(job.conversationId, job.sendId)
        if (attempt.cancelled || options.shutdownSignal?.aborted)
          throw issue("tool_dispatch_start", "Pre-model Tool Dispatcher startup was cancelled")
        const launcher = await trustedLauncher(owner.policy)
        if (attempt.cancelled || options.shutdownSignal?.aborted)
          throw issue("tool_dispatch_start", "Pre-model Tool Dispatcher startup was cancelled")
        const { workspace_path, runtime_path, workspace_mode, ...fields } = owner.policy
        const worker = new NativeToolResident(launcher.executable, launcher.args,
          launcher.cwd, { workspace_path, runtime_path, ...fields }, options.launch,
          options.startupTimeoutMs, options.shutdownSignal)
        attempt.worker = worker
        if (attempt.cancelled) worker.stop(issue("tool_dispatch_start", "Pre-model startup cancelled"))
        await worker.readyForCalls()
        if (attempt.cancelled || options.shutdownSignal?.aborted)
          throw issue("tool_dispatch_start", "Pre-model Tool Dispatcher startup was cancelled")
        sessions.set(key, { resident: worker, policy: structuredClone(owner.policy),
          release: owner.release, queue: Promise.resolve(), active: false, closing: false,
          enabled: new Set(), mcpRoutes: new Map() })
      } catch (cause) {
        attempt.worker?.stop(cause)
        if (attempt.worker) try { await attempt.worker.terminated() }
        catch (cleanup) {
          if (owner) await owner.release()
          throw { source: "chat_workspace", operation: "tool_dispatch_start",
            type: "dependency_error", message: "Dispatcher startup and worker termination failed",
            data: [], causes: [originalError(cause), originalError(cleanup)] } satisfies ErrorShape
        }
        if (owner) try { await owner.release() }
        catch (cleanup) {
          throw { source: "chat_workspace", operation: "tool_dispatch_start",
            type: "dependency_error", message: "Dispatcher startup and lease release failed",
            data: [], causes: [originalError(cause), originalError(cleanup)] } satisfies ErrorShape
        }
        throw cause
      } finally {
        if (preparing.get(key) === attempt) preparing.delete(key)
      }
    },
    async run(job: Job): Promise<ToolReply | null> {
      if ("kind" in job) {
        if (job.kind === "start") {
          await this.prepare(job)
          return null
        }
        if (job.kind !== "close") throw issue("tool_dispatch", "Unknown lifecycle request")
        const key = sessionKey(job)
        const inFlight = preparing.get(key)
        if (inFlight) {
          inFlight.cancelled = true
          inFlight.worker?.stop(issue("tool_dispatch_close", "Send closed during dispatcher startup"))
        }
        const prior = sessions.get(key)
        sessions.delete(key)
        if (prior) try {
          prior.closing = true
          if (prior.active) prior.resident?.stop(issue("tool_dispatch_close",
            "Send ended while a native tool call was running"))
          await prior.queue
          await prior.resident?.close()
        }
        finally { await prior.release() }
        return null
      }
      if (!object(job) || !safeText(job.id)
        || !safeText(job.conversationId) || !safeText(job.sendId)
        || !safeText(job.turnId) || !safeText(job.toolIndex)
        || !object(job.toolCall) || !safeText(job.toolCall.id)
        || !object(job.toolCall.function) || !safeText(job.toolCall.function.name)
        || typeof job.toolCall.function.arguments !== "string")
        throw issue("tool_dispatch", "Invalid authorized Root tool job or routing identity")
      const state = stateFor(job)
      const result = state.queue.then(async () => {
        if (state.closing) throw issue("tool_dispatch", "Send already closed")
        state.active = true
        try {
          await syncApprovedWritePaths(job, state)
          return job.hostOutcome === undefined
            ? await execute(job, state, job.toolCall, job.trustedUnsandboxed === true)
            : await executeHostOutcome(job)
        } finally { state.active = false }
      })
      state.queue = result.then(() => undefined, () => undefined)
      return result
    },
    async close(): Promise<void> {
      for (const attempt of preparing.values()) {
        attempt.cancelled = true
        attempt.worker?.stop(issue("tool_dispatch_close", "Dispatcher service was closed"))
      }
      const owned = [...sessions.values()]
      sessions.clear()
      for (const item of owned) {
        item.closing = true
        if (item.active) item.resident?.stop(issue("tool_dispatch_close",
          "Dispatcher service terminated during a native tool call"))
      }
      const results = await Promise.allSettled(owned.map(async item => {
        try { await item.queue; await item.resident?.close() }
        finally { await item.release() }
      }))
      const errors = results.filter(result => result.status === "rejected")
        .map(result => originalError((result as PromiseRejectedResult).reason))
      if (errors.length) throw { source: "chat_workspace", operation: "tool_dispatch_close",
        type: "dependency_error", message: "Failed to close Tool Dispatcher residents",
        data: [], causes: errors } satisfies ErrorShape
    },
  }
}

export async function runWorkspaceToolDispatchService(args: {
  rootUrl: string; shutdownSignal?: AbortSignal
  /** Only for tests: the production launcher is taken from runtimev2.toml. */
  launch?: NativeLauncher
  resolvePolicy: (conversationId: string, sendId: string) =>
    Promise<{ policy: JsonObject; release(): Promise<void> }>
}): Promise<void> {
  const endpoint = exactRootEndpoint(args.rootUrl)
  const serviceAbort = new AbortController()
  const stop = () => serviceAbort.abort()
  if (args.shutdownSignal?.aborted) stop()
  else args.shutdownSignal?.addEventListener("abort", stop, { once: true })
  const request = async (body: JsonObject, serialized = json({ request: body })) => {
    if (serviceAbort.signal.aborted)
      throw nativeFailure("tool_dispatch_http", "cancelled", "Root transport was closed")
    const attemptAbort = new AbortController()
    let timedOut = false
    const abortAttempt = () => attemptAbort.abort()
    const timer = setTimeout(() => { timedOut = true; abortAttempt() }, 30_000)
    serviceAbort.signal.addEventListener("abort", abortAttempt, { once: true })
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: serialized,
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: attemptAbort.signal,
      })
      // A proxy may lose the response after Root has committed the receipt.
      // The immutable job ID and routing tuple make retry safe at the Root
      // broker's idempotent acknowledgment boundary.
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
        await response.body?.cancel()
        throw nativeFailure("tool_dispatch_http", "transient_http",
          "Root Backend is temporarily unavailable", [{ status: response.status }])
      }
      let result: unknown
      try { result = await response.json() }
      catch (cause) {
        throw { ...protocolError("Root Backend returned malformed JSON", [{ status: response.status }]),
          causes: [originalError(cause)] } satisfies ErrorShape
      }
      if (!response.ok) {
        if (object(result) && is_hh_error(result.error)) throw result.error
        throw issue("tool_dispatch_http", "Root Backend HTTP endpoint rejected the request",
          [{ status: response.status }])
      }
      if (!object(result) || !Object.hasOwn(result, "error"))
        throw issue("tool_dispatch_http", "Invalid Root Backend result envelope")
      if (result.error !== null) {
        if (!is_hh_error(result.error))
          throw protocolError("Root Backend returned an invalid six-field HTTP error")
        throw result.error
      }
      return result.value
    } catch (cause) {
      if (timedOut && !serviceAbort.signal.aborted)
        throw { ...nativeFailure("tool_dispatch_http", "timeout_error",
          "Root Backend did not acknowledge the HTTP request within 30 seconds"),
          causes: [originalError(cause)] } satisfies ErrorShape
      throw cause
    } finally {
      clearTimeout(timer)
      serviceAbort.signal.removeEventListener("abort", abortAttempt)
    }
  }
  const pauseRetry = async (ms: number): Promise<void> =>
    new Promise<void>((resolvePause, rejectPause) => {
      if (serviceAbort.signal.aborted) {
        rejectPause(nativeFailure("tool_dispatch_result", "cancelled", "Tool result submission was cancelled"))
        return
      }
      const cancelled = () => {
        clearTimeout(timer)
        rejectPause(nativeFailure("tool_dispatch_result", "cancelled", "Tool result submission was cancelled"))
      }
      const timer = setTimeout(() => {
        serviceAbort.signal.removeEventListener("abort", cancelled)
        resolvePause()
      }, ms)
      serviceAbort.signal.addEventListener("abort", cancelled, { once: true })
    })
  const retryableSubmission = (cause: unknown): boolean =>
    cause instanceof TypeError || is_hh_error(cause)
      && cause.source === "chat_workspace" && cause.operation === "tool_dispatch_http"
      && (cause.type === "transient_http" || cause.type === "timeout_error")
  const submitResult = async (job: ToolJob, outcome: {
    value: ToolReply | null; error: ErrorShape | null
  }): Promise<void> => {
    const packet = { method: "tool_dispatch_result", id: job.id,
      routing: routing(job), result: outcome }
    // Reuse exactly the same bytes for every ambiguous delivery attempt. Root
    // must ACK duplicates of this job ID only when both routing and payload
    // equal its already committed result; never execute the native call twice.
    const serialized = json({ request: packet })
    const delays = [250, 500, 1_000, 2_000, 4_000]
    const failures: ErrorShape[] = []
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        if (await request(packet, serialized) !== true)
          throw protocolError("Root Backend did not acknowledge the original tool result")
        return
      } catch (cause) {
        if (serviceAbort.signal.aborted || !retryableSubmission(cause))
          throw cause
        failures.push(originalError(cause))
        if (attempt === delays.length)
          throw { source: "chat_workspace", operation: "tool_dispatch_result",
            type: "dependency_error", message: "Root did not acknowledge the original tool result",
            data: [{ id: job.id, attempts: attempt + 1 }], causes: failures } satisfies ErrorShape
        await pauseRetry(delays[attempt]!)
      }
    }
  }
  const executor = createWorkspaceToolDispatcher({
    launch: args.launch,
    resolvePolicy: args.resolvePolicy,
    shutdownSignal: serviceAbort.signal,
    onEvent: async (event, job) => {
      // Native events are separate from the original raw result. A failure
      // to display progress must never replace or lose the actual tool result.
      await request({ method: "tool_dispatch_event", id: job.id,
        routing: routing(job), event })
    },
  })
  const isStaleCancellation = (cause: unknown,
    operation: "tool_dispatch_start" | "tool_dispatch_result"): boolean =>
    is_hh_error(cause) && cause.source === "backend"
    && cause.operation === operation && cause.type === "validation_error"
    && (operation === "tool_dispatch_start"
      ? cause.message === "Unknown, stale or unissued dispatcher start"
      : cause.message === "Unknown, stale or undelivered tool result")
  const handleJob = async (job: Job): Promise<void> => {
      if ("kind" in job && job.kind === "close") {
        try { await executor.run(job) }
        catch (cause) {
          process.stderr.write(json({ source: "chat_workspace", operation: "tool_dispatch_close",
            error: originalError(cause) }) + "\n")
        }
        return
      }
      if ("kind" in job && job.kind === "start") {
        let readyError: ErrorShape | null = null
        try {
          await executor.prepare(job)
        } catch (cause) { readyError = originalError(cause) }
        try { await request({ method: "tool_dispatch_started", id: job.id,
          result: readyError === null
            ? { value: true, error: null } : { value: null, error: readyError } }) }
        catch (cause) {
          // Root can cancel an already delivered start while native init runs.
          // Its stale acknowledgment must close that Send without poisoning the
          // independent Workspace service or other resident processes.
          if (!isStaleCancellation(cause, "tool_dispatch_start")) throw cause
          await executor.run({ kind: "close", id: job.id,
            conversationId: job.conversationId, sendId: job.sendId })
        }
        return
      }
      let result: ToolReply | null
      try { result = await executor.run(job) }
      catch (cause) {
        // Preserve the native six-field error verbatim. A failed tool call
        // still yields its own paired native error result in Session. It must
        // not stop the entire Chat Workspace dispatcher service.
        const outcome = { value: null, error: originalError(cause) }
        try {
          await submitResult(job, outcome)
        }
        catch (submission) {
          if (!isStaleCancellation(submission, "tool_dispatch_result")) throw submission
        }
        return
      }
      if (result !== null)
        // Never normalize, project, flatten, redact or reconstruct the
        // dispatcher success output: send the identical parsed object.
        try {
          await submitResult(job, { value: result, error: null })
        }
        catch (submission) {
          if (!isStaleCancellation(submission, "tool_dispatch_result")) throw submission
        }
  }
  // Keep fetching Root terminal events while a native execute or init is
  // pending. A cancelled Send can then deliver its close immediately and
  // terminate that resident instead of waiting forever for the tool result.
  const activeJobs = new Set<Promise<void>>()
  let taskFailure: unknown
  const dispatch = (job: Job) => {
    const task = handleJob(job)
    activeJobs.add(task)
    void task.then(() => activeJobs.delete(task), cause => {
      activeJobs.delete(task)
      if (!serviceAbort.signal.aborted) {
        taskFailure = cause
        serviceAbort.abort()
      }
    })
  }
  try {
    while (!serviceAbort.signal.aborted) {
      let fetched: unknown
      try { fetched = await request({ method: "tool_dispatch_next" }) }
      catch (cause) {
        if (serviceAbort.signal.aborted) break
        throw cause
      }
      if (fetched === null) continue
      if (!object(fetched) || !safeText(fetched.id))
        throw issue("tool_dispatch_http", "Root Backend sent an invalid tool job")
      dispatch(fetched as Job)
    }
  } finally {
    serviceAbort.abort()
    args.shutdownSignal?.removeEventListener("abort", stop)
    try { await executor.close() }
    finally { await Promise.allSettled([...activeJobs]) }
  }
  if (taskFailure !== undefined) throw taskFailure
}
