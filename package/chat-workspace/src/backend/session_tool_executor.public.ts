import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, parse as parsePath, resolve } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"

type Packet = Record<string, unknown>
type Lease = { policy: Packet; release(): Promise<void> }
type TerminalGrant = {
  turnId: string | bigint
  toolIndex: string | bigint
  toolCallId: string
  commands: unknown
  childIndex?: number
}
type LocalToolApproval = {
  conversationId: string
  sendId: string
  requestId: string
  toolCallId: string
  signal: AbortSignal
} & (
  | { action: "workspace_access"; path: string; reason?: string }
  | { action: "terminal_unsandboxed"; commands: string[] }
)
type Ready = { policy: Packet }
type ToolRoute = { turnId: string; toolIndex: string; toolCallId: string }
type AgentToolScope = ToolRoute & { conversationId: string; sendId: string; signal: AbortSignal }
type Running = {
  value: Ready
  close(): Promise<void>
  grantWorkspace(path: string): Promise<{ granted: true }>
  grantTerminal(info: TerminalGrant): { granted: true }
  dispatch(packet: Packet): Promise<Packet>
}
type Resident = {
  close(): Promise<void>
  ready: Promise<Ready>
  grantWorkspace(path: string): Promise<{ granted: true }>
  grantTerminal(info: TerminalGrant): Promise<{ granted: true }>
  dispatch(packet: Packet): Promise<Packet>
}
const object = (value: unknown): value is Packet =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const fault = (operation: string, message: string, data: unknown[] = [],
  type = "dependency_error") =>
  ({ source: "chat_workspace", operation, type, message, data, causes: [] })
const samePath = (left: string, right: string): boolean =>
  process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right)
const validId = (value: unknown): value is string =>
  typeof value === "string" && !!value && !value.includes("\0")
const numericId = (value: unknown): string | null => {
  const text = typeof value === "bigint" ? value.toString() : value
  return typeof text === "string" && /^(0|[1-9][0-9]*)$/.test(text) ? text : null
}
const resultFor = (call: Packet, value: unknown) => ({
  tool_call: call, result_message: { role: "tool", tool_call_id: call.id, content: JSON.stringify(value) },
})

export function createSessionToolExecutorOwner(options: {
  executable: string
  executorExecutable?: string
  launchExecutor?: typeof spawn
  resolvePolicy(conversationId: string, sendId: string): Promise<Lease>
  report(cause: unknown): void
  approveTool?(request: LocalToolApproval): Promise<boolean | string>
  /** The physical Chat service alone resolves conversation ownership and delivery. */
  listConversations?(scope: AgentToolScope): Promise<unknown>
  sendMessage?(scope: AgentToolScope, message: {
    id: string; conversationId: string; text: string
  }): Promise<unknown>
  /** Forward original native EventPort frames while this request is active. */
  reportProgress?: (input: {
    conversationId: string; sendId: string; turnId: string; toolIndex: string
    toolCallId: string; requestId: string; offset: number; events: Packet[]
  }) => Promise<void>
}) {
  const residents = new Map<string, Resident>()
  const key = (conversationId: string, sendId: string) => JSON.stringify([conversationId, sendId])
  let closed = false

  async function start(conversationId: string, sendId: string, conversationDbPath: string,
    stop: AbortSignal): Promise<Running> {
    const lease = await options.resolvePolicy(conversationId, sendId)
    let shutdown: (() => Promise<void>) | undefined
    try {
      stop.throwIfAborted()
      const child = (options.launchExecutor ?? spawn)(options.executorExecutable ?? options.executable,
        options.executorExecutable ? [] : ["--", "session_tool_executor_v2"], {
        windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      })
      const startup = Promise.withResolvers<void>()
      const exited = Promise.withResolvers<void>()
      let failure: unknown
      const events: Packet[] = []
      const pending = new Map<string, unknown>()
      const direct = new Map<string, { resolve(): void; reject(cause: unknown): void }>()
      const directPackets = new Map<string, {
        resolve(packet: Packet): void; reject(cause: unknown): void; events: Packet[]
        request: Packet; progress: Promise<void>
      }>()
      const terminalApprovals = new Map<string, { commands: string[]; turnId: string; toolIndex: string }>()
      const executedCallIds = new Set<string>()
      let grants = Promise.resolve()
      let stderr = ""
      const fail = (cause: unknown) => {
        if (failure !== undefined) return
        failure = cause
        startup.reject(cause)
        for (const waiter of direct.values()) waiter.reject(cause)
        direct.clear()
        for (const waiter of directPackets.values()) waiter.reject(cause)
        directPackets.clear()
        if (!stop.aborted) options.report(cause)
      }
      const send = (id: string, packet: Packet) => {
        const reply = { ...packet, version: 1, id, events: events.splice(0) }
        const waiter = directPackets.get(id)
        if (waiter) {
          if (packet.operation === "event") {
            const offset = waiter.events.length
            waiter.events.push(...reply.events)
            if (reply.events.length && options.reportProgress && waiter.request.operation === "execute") {
              const call = waiter.request.call as Packet
              const frame = {
                conversationId, sendId, turnId: waiter.request.turn_id as string,
                toolIndex: waiter.request.tool_index as string, toolCallId: call.id as string,
                requestId: id, offset, events: reply.events,
              }
              // Report progress in order without blocking native execution.
              // Root deduplicates these indexed frames against the unchanged
              // full events[] returned in the final native response.
              waiter.progress = waiter.progress.then(() => options.reportProgress!(frame))
                .catch(cause => {
                  const error = is_hh_error(cause) ? cause : normalize_error(cause,
                    { source: "chat_workspace", operation: "tool_progress" })
                  process.stderr.write(JSON.stringify({ source: "chat_workspace",
                    operation: "tool_progress", error }) + "\n")
                })
            }
            return
          }
          directPackets.delete(id)
          const final = { ...reply, events: [...waiter.events, ...reply.events] }
          void waiter.progress.then(() => waiter.resolve(final), waiter.reject)
          return
        }
        // Every child response must belong to a locally admitted direct RPC.
        throw fault("tool_executor_packet", "Unexpected native executor response identity",
          [{ id }], "protocol_error")
      }
      const writeChild = (packet: Packet) => {
        if (failure !== undefined || stop.aborted || !child.stdin.writable)
          throw fault("tool_executor", "Native executor is unavailable", [], "state_error")
        child.stdin.write(JSON.stringify({ version: 1, ...packet }) + "\n")
      }
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4096) })
      child.stdin.on("error", fail)
      child.once("error", fail)
      child.once("close", (code, signal) => {
        if (!stop.aborted) fail(fault("tool_executor_process", "Native tool executor exited",
          [{ code, signal, stderr }]))
        exited.resolve()
      })
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      reader.on("line", line => {
        try {
          const packet: unknown = JSON.parse(line)
          if (!object(packet) || packet.version !== 1)
            throw fault("tool_executor_packet", "Invalid native executor packet")
          if (packet.operation === "ready") {
            if (packet.error !== null) throw packet.error
            startup.resolve()
          } else if (packet.operation === "event" && object(packet.event)) {
            events.push(packet.event)
            const active = [...pending].find(([id]) => directPackets.has(id))
              ?? [...pending].find(([, lane]) => lane === "ordinary" || lane === "batch")
            if (active) send(active[0], { operation: "event" })
            else if (events.length > 1024)
              throw fault("tool_executor_packet", "Native executor event buffer is full")
          } else {
            const id = packet.id
            if (typeof id !== "string")
              throw fault("tool_executor_packet", "Missing native executor response identity", [], "protocol_error")
            const directWaiter = direct.get(id)
            if (directWaiter) {
              direct.delete(id)
              if (packet.operation !== "granted"
                || !Object.hasOwn(packet, "error")
                || (packet.error !== null && !is_hh_error(packet.error)))
                directWaiter.reject(fault("grant_workspace", "Native policy grant returned an unexpected response",
                  [{ operation: packet.operation }], "protocol_error"))
              else if (packet.error !== null)
                directWaiter.reject(packet.error)
              else if (packet.value !== true)
                directWaiter.reject(fault("grant_workspace", "Native policy grant did not confirm success",
                  [], "protocol_error"))
              else directWaiter.resolve()
              return
            }
            if (!pending.delete(id))
              throw fault("tool_executor_packet", "Unknown native executor response identity")
            send(id, packet)
          }
        } catch (cause) { fail(cause) }
      })
      const sendDirectGrant = async (policy: Packet): Promise<void> => {
        const id = "chat.grant." + randomUUID()
        const ack = new Promise<void>((done, reject) => {
          direct.set(id, { resolve: done, reject })
        })
        try { writeChild({ operation: "grant", id, ...policy }) }
        catch (cause) { direct.delete(id); throw cause }
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([ack, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(fault("grant_workspace",
              "Native executor did not acknowledge the policy grant", [], "timeout")), 30_000)
          })])
        } catch (cause) {
          // The child may have applied a policy whose ACK was lost. No later
          // execution is safe until the resident has been closed.
          fail(cause)
          throw cause
        } finally {
          if (timer) clearTimeout(timer)
          direct.delete(id)
        }
      }
      const grantWorkspace = (path: string): Promise<{ granted: true }> => {
        const task = grants.then(async () => {
          if (!validId(path) || path !== path.trim() || !isAbsolute(path))
            throw fault("grant_workspace", "Workspace grant requires an absolute directory",
              [], "validation_error")
          const canonical = resolve(await realpath(resolve(path)))
          if (!samePath(path, canonical) || canonical === parsePath(canonical).root
            || !(await stat(canonical)).isDirectory())
            throw fault("grant_workspace", "Workspace grant requires a canonical non-root directory",
              [{ path }], "validation_error")
          const policy = lease.policy
          if (!["workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask"].includes(
            String(policy.workspace_mode)))
            throw fault("grant_workspace", "Repository mode forbids workspace write grants",
              [], "permission_denied")
          const previous = policy.write_paths
          const permissions = policy.filesystem_permissions
          if (!Array.isArray(previous) || previous.some(value => !validId(value) || !isAbsolute(value))
            || !Array.isArray(permissions) || permissions.some(value =>
              !object(value) || !validId(value.path) || !isAbsolute(value.path)
              || (value.access !== "read_only" && value.access !== "read_write"))
            || !validId(policy.workspace_path) || !isAbsolute(policy.workspace_path)
            || typeof policy.workspace_read_only !== "boolean")
            throw fault("grant_workspace", "Chat executor policy is malformed", [], "configuration_error")
          const already = previous.some(value => typeof value === "string" && samePath(value, canonical))
          const paths = already ? [...previous] : [...previous, canonical]
          const rules = permissions.filter(value => object(value)
            && !(value.access === "read_only" && typeof value.path === "string"
              && samePath(value.path, canonical)))
          const readOnly = samePath(policy.workspace_path, canonical)
            ? false : policy.workspace_read_only
          if (!already || rules.length !== permissions.length || readOnly !== policy.workspace_read_only) {
            await sendDirectGrant({ workspace_read_only: readOnly,
              write_paths: paths, filesystem_permissions: rules })
            if (stop.aborted || failure !== undefined)
              throw fault("grant_workspace", "Send closed before grant completion", [], "state_error")
            // Only a native ACK commits the Chat-held leased policy. Returning
            // success before it would give the Session a fictional permission.
            policy.write_paths = paths
            policy.filesystem_permissions = rules
            policy.workspace_read_only = readOnly
          }
          return { granted: true as const }
        })
        grants = task.then(() => undefined, () => undefined)
        return task
      }
      const grantTerminal = (info: TerminalGrant): { granted: true } => {
        if (stop.aborted || failure !== undefined)
          throw fault("grant_terminal", "Executor is not accepting approvals", [], "state_error")
        const turnId = numericId(info.turnId)
        const toolIndex = numericId(info.toolIndex)
        if (!turnId || turnId === "0" || toolIndex === null || !validId(info.toolCallId)
          || !Array.isArray(info.commands) || info.commands.length < 1 || info.commands.length > 32
          || !info.commands.every(command => validId(command))
          || (info.childIndex !== undefined && (!Number.isSafeInteger(info.childIndex)
            || info.childIndex < 0 || info.childIndex >= 64)))
          throw fault("grant_terminal", "Invalid exact terminal approval", [], "validation_error")
        const id = info.childIndex === undefined ? info.toolCallId
          : info.toolCallId + "/child/" + info.childIndex
        if (executedCallIds.has(id))
          throw fault("grant_terminal", "Approval arrived after this tool call was executed",
            [{ id }], "state_error")
        if (terminalApprovals.has(id))
          throw fault("grant_terminal", "Terminal call was already approved", [{ id }], "state_error")
        terminalApprovals.set(id, { turnId, toolIndex, commands: [...info.commands] })
        return { granted: true }
      }
      const policyToolResult = async (call: Packet, args: unknown): Promise<Packet | null> => {
        if (!object(call.function) || !validId(call.id)
          || typeof call.function.arguments !== "string") return null
        const name = call.function.name
        if (name !== "SessionPermissions" && name !== "RequestWorkspaceAccess") return null
        if (name === "SessionPermissions") {
          if (!object(args) || Object.keys(args).length !== 0)
            return resultFor(call, { status: "error", error: fault("SessionPermissions",
              "SessionPermissions accepts an empty object only", [], "validation_error") })
          const policy = lease.policy
          const paths = Array.isArray(policy.write_paths) ? [...policy.write_paths] : []
          const overrides = Array.isArray(policy.filesystem_permissions)
            ? [...policy.filesystem_permissions] : []
          const network = policy.network_access
          const text = [
            "active_repository: " + String(policy.workspace_path),
            "network_access: " + String(network),
            "host_loopback: " + String(policy.host_loopback),
            "filesystem_access: " + (policy.workspace_read_only ? "read_only" : "read_write"),
            "additional_writable_directories:" + (paths.length ? "\n" + paths.map(path => "- " + path).join("\n") : " none"),
            "filesystem_overrides:" + (overrides.length ? "\n" + overrides.map(item =>
              object(item) ? "- " + item.path + " | " + item.access : "- invalid").join("\n") : " none"),
          ].join("\n") + "\n"
          const value = { active_repository: policy.workspace_path,
            network_access: network, host_loopback: policy.host_loopback,
            filesystem_access: policy.workspace_read_only ? "read_only" : "read_write",
            additional_writable_directories: paths, filesystem_overrides: overrides, modelText: text }
          return resultFor(call, { results: [{ ok: true, error: null, value }] })
        }
        const requested = object(args) && typeof args.path === "string" ? args.path : ""
        let approved = false
        if (requested && isAbsolute(requested) && !requested.includes("\0")) {
          try {
            const canonical = resolve(await realpath(requested))
            approved = (await stat(canonical)).isDirectory()
              && Array.isArray(lease.policy.write_paths)
              && lease.policy.write_paths.some(path => typeof path === "string"
                && samePath(path, canonical))
          } catch { /* A missing or invalid directory remains denied. */ }
        }
        return resultFor(call, { status: approved ? "approved" : "denied",
          access: approved ? "read_write" : "none", path: requested,
          applies_to: approved ? "following_tools" : "none" })
      }
      shutdown = async () => {
        terminalApprovals.clear()
        executedCallIds.clear()
        child.stdin.end()
        const deadline = setTimeout(() => child.kill(), 5_000)
        try { await exited.promise }
        finally { clearTimeout(deadline); reader.close() }
      }
      stop.addEventListener("abort", () => {
        const cancelled = fault("tool_executor_start", "Native executor was cancelled", [], "cancelled")
        startup.reject(cancelled)
        for (const waiter of direct.values()) waiter.reject(cancelled)
        direct.clear()
        for (const waiter of directPackets.values()) waiter.reject(cancelled)
        directPackets.clear()
      }, { once: true })
      const timer = setTimeout(() => fail(fault("tool_executor_start", "Native executor did not confirm readiness")), 30_000)
      child.stdin.write(JSON.stringify({ version: 1, operation: "init", policy: {
        ...lease.policy, conversation_db_path: conversationDbPath,
      } }) + "\n")
      try { await startup.promise }
      finally { clearTimeout(timer) }
      stop.throwIfAborted()
      const executePacket = async (packet: Packet): Promise<void> => {
        const id = packet.id as string
        await grants
        if (failure !== undefined || stop.aborted)
          throw fault("tool_executor", "Executor is no longer available", [], "state_error")
        if (packet.operation === "execute") {
          if (packet.trusted_unsandboxed !== undefined && packet.trusted_unsandboxed !== false) {
            send(id, { operation: "failed", value: null,
              error: fault("grant_terminal", "Session cannot grant unsandboxed execution",
                [], "permission_denied") })
            return
          }
          const call = packet.call
          if (!object(call) || !validId(call.id) || !object(call.function)
            || typeof call.function.name !== "string" || typeof call.function.arguments !== "string") {
            send(id, { operation: "failed", value: null,
              error: fault("tool_executor", "Invalid canonical tool call", [], "validation_error") })
            return
          }
          const replay = executedCallIds.has(call.id)
          executedCallIds.add(call.id)
          const name = call.function.name
          let args: unknown
          if (["SessionPermissions", "RequestWorkspaceAccess", "TerminalRun",
            "SendMessage", "ListConversations"].includes(name)) {
            try { args = JSON.parse(call.function.arguments) } catch { args = null }
          }
          if (name === "SendMessage" || name === "ListConversations") {
            // Only canonical, owner-correlated execute packets reach this
            // resident. Model arguments never choose sender or repository.
            const scope = { conversationId, sendId, turnId: packet.turn_id as string,
              toolIndex: packet.tool_index as string, toolCallId: call.id, signal: stop }
            const invalid = (message: string) => fault(name, message, [], "validation_error")
            let value: unknown
            try {
              if (!object(args)) throw invalid(name + " requires JSON object arguments")
              if (name === "ListConversations") {
                if (Object.keys(args).length) throw invalid("ListConversations accepts no arguments")
                if (!options.listConversations) throw fault(name, "Conversation listing is unavailable")
                value = await options.listConversations(scope)
              } else {
                const one = typeof args.conversationId === "string"
                const many = Array.isArray(args.conversationIds)
                if (one === many || Object.keys(args).some(key =>
                  !["conversationId", "conversationIds", "text"].includes(key))
                  || typeof args.text !== "string" || !args.text.trim() || args.text.includes("\0")
                  || Buffer.byteLength(args.text, "utf8") > 65536)
                  throw invalid("SendMessage requires text and exactly one of conversationId or conversationIds")
                const targets = many ? args.conversationIds as unknown[] : [args.conversationId]
                if (!targets.length || targets.length > 64 || new Set(targets).size !== targets.length
                  || targets.some(target => typeof target !== "string" || !target
                    || target.includes("\0") || target.length > 160))
                  throw invalid("SendMessage accepts 1..64 unique nonempty conversation IDs")
                if (!options.sendMessage) throw fault(name, "Conversation messaging is unavailable")
                const deliveries = []
                for (const target of targets as string[]) {
                  stop.throwIfAborted()
                  // The old colon namespace is valid historical metadata but
                  // not a Root Send ID. Use the canonical wire-safe namespace.
                  // A batch child's canonical call.id already identifies its
                  // parent and child index, independent of model-selected IDs.
                  const inputId = "tool-send-" + createHash("sha256").update(JSON.stringify([
                    conversationId, sendId, scope.turnId, scope.toolIndex, scope.toolCallId, "", target,
                  ])).digest("hex")
                  try {
                    const delivered = await options.sendMessage(scope, {
                      id: inputId, conversationId: target, text: args.text,
                    })
                    deliveries.push({ conversationId: target, value: delivered, error: null })
                  } catch (cause) {
                    if (!many) throw cause
                    deliveries.push({ conversationId: target, value: null,
                      error: normalize_error(cause, { source: "chat_workspace", operation: name }) })
                  }
                }
                value = many ? { deliveries } : deliveries[0]?.value
              }
            } catch (cause) {
              // Native's model formatter recognizes status:error; the explicit
              // null value also preserves the Tool Status value/error envelope.
              value = { status: "error", value: null,
                error: normalize_error(cause, { source: "chat_workspace", operation: name }) }
            }
            stop.throwIfAborted()
            send(id, { operation: "executed", value: resultFor(call, value), error: null })
            return
          }
          const approvalScope = { conversationId, sendId, requestId: id, toolCallId: call.id, signal: stop }
          if (!replay && options.approveTool && name === "RequestWorkspaceAccess"
            && object(args) && validId(args.path) && isAbsolute(args.path)) {
            const decision = await options.approveTool({ ...approvalScope, action: "workspace_access",
              path: args.path, ...(typeof args.reason === "string" ? { reason: args.reason } : {}) })
            stop.throwIfAborted()
            if (typeof decision === "string") await grantWorkspace(decision)
          }
          const local = await policyToolResult(call, args)
          if (local) {
            send(id, { operation: "executed", value: local, error: null })
            return
          }
          const approved = terminalApprovals.get(call.id)
          let permitted = false
          if (approved) {
            terminalApprovals.delete(call.id)
            permitted = !replay && call.function.name === "TerminalRun" && object(args)
              && (packet.turn_id === undefined || packet.turn_id === approved.turnId)
              && (packet.tool_index === undefined || packet.tool_index === approved.toolIndex)
              && args.sandbox === false && Array.isArray(args.commands)
              && JSON.stringify(args.commands) === JSON.stringify(approved.commands)
            if (!permitted) {
              send(id, { operation: "failed", value: null,
                error: fault("grant_terminal", "Approved terminal call identity or commands changed",
                  [{ callId: call.id }], "permission_denied") })
              return
            }
          } else if (!replay && options.approveTool && name === "TerminalRun" && object(args)
            && args.sandbox === false && Array.isArray(args.commands) && args.commands.length > 0
            && args.commands.length <= 32 && args.commands.every(validId)) {
            permitted = await options.approveTool({ ...approvalScope, action: "terminal_unsandboxed",
              commands: [...args.commands] }) === true
          }
          stop.throwIfAborted()
          pending.set(id, packet.lane)
          writeChild({ ...packet, trusted_unsandboxed: permitted })
          return
        }
        pending.set(id, packet.lane)
        writeChild(packet)
      }
      const dispatch = (packet: Packet): Promise<Packet> => {
        if (stop.aborted || failure !== undefined || pending.has(String(packet.id))
          || directPackets.has(String(packet.id)))
          return Promise.reject(fault("tool_executor_packet",
            "Native executor is unavailable or packet ID is already active", [], "state_error"))
        return new Promise<Packet>((resolvePacket, rejectPacket) => {
          directPackets.set(packet.id as string, { resolve: resolvePacket,
            reject: rejectPacket, events: [], request: packet, progress: Promise.resolve() })
          void executePacket(packet).catch(cause => {
            pending.delete(packet.id as string)
            directPackets.delete(packet.id as string)
            rejectPacket(cause)
          })
        })
      }
      return {
        value: { policy: lease.policy },
        async close() { try { await shutdown?.() } finally { await lease.release() } },
        grantWorkspace,
        grantTerminal,
        dispatch,
      }
    } catch (cause) {
      try { await shutdown?.() } finally { await lease.release() }
      throw is_hh_error(cause) ? cause : normalize_error(cause,
        { source: "chat_workspace", operation: "tool_executor_start" })
    }
  }

  return {
    prepare(conversationId: string, sendId: string, conversationDbPath: string) {
      const id = key(conversationId, sendId)
      if (closed || residents.has(id)) throw fault("tool_executor_start", "Executor owner is closed or Send is already prepared")
      const stop = new AbortController()
      const opening = start(conversationId, sendId, conversationDbPath, stop.signal)
      let cleanup: Promise<void> | undefined
      const receipts = new Map<string, { fingerprint: string; response: Promise<Packet> }>()
      const slots = new Map<string, string>()
      const calls = new Map<string, string>()
      // Native EventPort frames are emitted without a per-call ID. Serialize
      // direct RPCs within one Send so each returned packet owns its events.
      let directQueue: Promise<void> = Promise.resolve()
      const resident: Resident = {
        ready: opening.then(item => item.value),
        async grantWorkspace(path) {
          if (stop.signal.aborted || cleanup)
            throw fault("grant_workspace", "Send is no longer active", [], "state_error")
          return (await opening).grantWorkspace(path)
        },
        async grantTerminal(info) {
          if (stop.signal.aborted || cleanup)
            throw fault("grant_terminal", "Send is no longer active", [], "state_error")
          return (await opening).grantTerminal(info)
        },
        dispatch(packet) {
          if (stop.signal.aborted || cleanup)
            return Promise.reject(fault("tool_dispatch", "Send is no longer active", [], "state_error"))
          const fingerprint = JSON.stringify(packet)
          const previous = receipts.get(packet.id as string)
          if (previous) {
            if (previous.fingerprint !== fingerprint)
              return Promise.reject(fault("tool_dispatch",
                "A native request ID was reused with a different packet", [], "protocol_error"))
            return previous.response
          }
          if (packet.operation === "execute") {
            const callId = (packet.call as Packet).id as string
            // An Execute batch legitimately runs several distinct child call
            // IDs at the same parent turn/index. Correlate the full tuple.
            const slot = JSON.stringify([packet.turn_id ?? null,
              packet.tool_index ?? null, callId])
            if (slots.has(slot) || calls.has(callId))
              return Promise.reject(fault("tool_dispatch",
                "A native tool identity was already executed with another request ID",
                [{ callId }], "state_error"))
            slots.set(slot, packet.id as string)
            calls.set(callId, packet.id as string)
          }
          const response = directQueue.then(async () => (await opening).dispatch(packet))
          directQueue = response.then(() => undefined, () => undefined)
          receipts.set(packet.id as string, { fingerprint, response })
          return response
        },
        close() {
          return cleanup ??= (async () => {
            stop.abort()
            try { await (await opening.catch(() => null))?.close() }
            finally { if (residents.get(id) === resident) residents.delete(id) }
          })()
        },
      }
      residents.set(id, resident)
      void resident.ready.catch(() => { if (residents.get(id) === resident) residents.delete(id) })
      return resident.ready
    },
    async grantWorkspace(conversationId: string, sendId: string, path: string) {
      const active = residents.get(key(conversationId, sendId))
      if (!active || closed)
        throw fault("grant_workspace", "No active Chat executor for this Send", [], "state_error")
      return active.grantWorkspace(path)
    },
    async grantTerminal(conversationId: string, sendId: string, info: TerminalGrant) {
      const active = residents.get(key(conversationId, sendId))
      if (!active || closed)
        throw fault("grant_terminal", "No active Chat executor for this Send", [], "state_error")
      return active.grantTerminal(info)
    },
    async toolDispatch(conversationId: string, sendId: string, route: ToolRoute, packet: Packet) {
      const active = residents.get(key(conversationId, sendId))
      if (!active || closed)
        throw fault("tool_dispatch", "No active Chat executor for this Send", [], "state_error")
      if (!object(packet) || packet.version !== 1
        || typeof packet.id !== "string" || !/^tool\.reply\.\d+\.\d+$/.test(packet.id)
        || packet.operation !== "execute"
        || !["ordinary", "batch", "isolated"].includes(String(packet.lane))
        || !object(packet.call) || !validId(packet.call.id)
        || packet.call.id !== route.toolCallId || !object(packet.call.function)
        || !validId(packet.call.function.name)
        || typeof packet.call.function.arguments !== "string"
        || !numericId(route.turnId) || route.turnId === "0"
        || numericId(route.toolIndex) === null
        || packet.turn_id !== route.turnId
        || packet.tool_index !== route.toolIndex
        || packet.trusted_unsandboxed !== undefined && packet.trusted_unsandboxed !== false
        || Object.keys(packet).some(name => !["version", "id", "operation", "lane", "call",
          "turn_id", "tool_index", "trusted_unsandboxed"].includes(name)))
        throw fault("tool_dispatch", "Native packet does not match its exact Root routing identity",
          [], "protocol_error")
      // The original C++ request already contains both coordinates. Forward
      // its exact packet to the existing Chat-owned native executor.
      return active.dispatch(packet)
    },
    async toolFinish(conversationId: string, sendId: string, packet: Packet) {
      const active = residents.get(key(conversationId, sendId))
      if (!active || closed)
        throw fault("tool_finish", "No active Chat executor for this Send", [], "state_error")
      if (!object(packet) || packet.version !== 1
        || typeof packet.id !== "string" || !/^tool\.reply\.\d+\.\d+$/.test(packet.id)
        || packet.operation !== "finish"
        || Object.keys(packet).some(name => !["version", "id", "operation"].includes(name)))
        throw fault("tool_finish", "Invalid original native finish packet", [], "protocol_error")
      return active.dispatch(packet)
    },
    async release(conversationId: string, sendId: string) {
      await residents.get(key(conversationId, sendId))?.close()
    },
    async close() {
      closed = true
      await Promise.all([...residents.values()].map(resident => resident.close()))
    },
  }
}
