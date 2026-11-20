import { readFile } from "node:fs/promises"
import { parse } from "smol-toml"
import { dirname, resolve } from "node:path"
import { Decoder, Encoder } from "cbor-x"
import type { hostError } from "../error.shared_leaf.js"
import type {
  MutableTerminalDisplayBuffer, TerminalInfo, TerminalRequestBuffer,
} from "./ui-contract.js"
import { installedExecutable } from "../lib/runtime-install.shared_leaf.js"
import { isJsonObject } from "../lib/json-object.shared_leaf.js"

export type TerminalBridge = {
  requestBuffer: TerminalRequestBuffer
  start(): void
  stop(): void
  shutdown(): Promise<void>
}
type HHError = ReturnType<typeof hostError>
type NormalizeError = (cause: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => HHError

type Packet = Record<string, unknown>
/** The native channel implementation belongs to Host composition. Terminal
 * streaming needs only the protocol operations below, not its constructor or
 * ownership policy. The concrete Message Hub object satisfies this port. */
type TerminalHubMessage = {
  kind: "data" | "receipt"
  message_id: string
  address: string
  status: string
  payload: Uint8Array
}
type TerminalHubConnection = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<unknown>
  receive(handle: string): Promise<TerminalHubMessage>
  close(): void
}
const object = (value: unknown): value is Packet =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// The Terminal bridge owns its error boundaries; keep the native causal tree
// intact and identify the absent resident only from its concrete OS failure.
export function terminalBridgeError(
  operation: string, type: string, message: string,
  data: unknown[] = [], causes: HHError[] = [],
): HHError {
  return { source: "terminal_bridge", operation, type, message, data, causes }
}

export function normalizeTerminalError(cause: unknown, operation: string, endpoint: string,
  normalizeError: NormalizeError): HHError {
  return normalizeError(cause, {
    source: "terminal_bridge", operation, data: [{ endpoint }],
  })
}

export function isMissingTerminalRuntime(error: HHError): boolean {
  const visit = (entry: HHError): boolean => (
    entry.data.some(item => {
      if (!isJsonObject(item)) return false
      if (item.syscall === "connect" && item.code === "ENOENT") return true
      if (item.code === 2 && entry.type === "system_error") return true
      return false
    }) || entry.causes.some(visit)
  )
  return visit(error)
}

const delay = (ms: number) => new Promise<void>(complete => setTimeout(complete, ms))
const cborEncoder = new Encoder({ useRecords: false, structuredClone: false, pack: false })
const cborDecoder = new Decoder({ useRecords: false, mapsAsObjects: true })
const encodePacket = (value: unknown): Uint8Array => cborEncoder.encode(value)
const decodePacket = (value: Uint8Array): unknown => cborDecoder.decode(value)
const terminalEndpoint = (ownerId: string) => process.platform === "win32"
  ? `\\\\.\\pipe\\hh-terminal-v2-${ownerId}`
  : `/tmp/hh-terminal-v2-${ownerId}.sock`
const binaryPath = async (runtimePath: string): Promise<string> => {
  let text: string
  try {
    text = await readFile(runtimePath, "utf8")
  } catch (error) {
    // Probe absence before validating a configuration that may only exist
    // after TerminalRun. A missing daemon means no native stream is active.
    if (object(error) && error.code === "ENOENT")
      return installedExecutable("homegrowth_harness.exe")
    throw error
  }
  const parsed: unknown = parse(text)
  const executable = object(parsed) && object(parsed.runtime)
    ? parsed.runtime.session_runtime_executable : undefined
  if (!object(executable) || typeof executable.path !== "string") throw terminalBridgeError(
    "terminal_executable", "configuration_error", "Session executable for Hub client is missing",
    [{ runtimePath }])
  return resolve(dirname(runtimePath), executable.path)
}
const checkDelivery = (packet: TerminalHubMessage, operation: string): boolean => {
  if (packet.kind !== "receipt") return false
  if (packet.status === "accepted" || packet.status === "delivered") return true
  throw terminalBridgeError(operation, "dependency_error", "Message Hub delivery not confirmed",
    [{ message_id: packet.message_id, delivery_status: packet.status }])
}

/** Mirror Session V2's runtimev2.toml timeout contract. -1 is UINT32_MAX,
 * not an arbitrary 10-second UI default. The terminal owner policy is
 * validated in native code; the Host only forwards this operational limit.
 */
async function configuredTimeoutMs(runtimePath: string): Promise<number> {
  const parsed: unknown = parse(await readFile(runtimePath, "utf8"))
  const runtime = object(parsed) ? parsed.runtime : undefined
  const value = object(runtime) ? runtime.tool_result_timeout_ms : undefined
  if (typeof value !== "number" || !Number.isInteger(value)
    || (value !== -1 && (value <= 0 || value > 0xffffffff))) {
    throw terminalBridgeError("runtime_timeout", "configuration_error",
      "Invalid runtime.tool_result_timeout_ms", [
        { path: runtimePath, field: "runtime.tool_result_timeout_ms", value },
      ])
  }
  return value === -1 ? 0xffffffff : value
}

/** Host-only Message Hub bridge. No Session API, Send buffer, UI output history or DB. */
export function createTerminalBridge(options: {
  isError(value: unknown): value is HHError
  normalizeError: NormalizeError
  connectHub(endpoint: string, executable: string): Promise<TerminalHubConnection>
  ownerId: string
  workspace: string
  runtimePath: string
  conversationDbPath: string
  networkAccess: () => "none" | "internet_client"
  /** Optional native-stream observer, not a TUI panel subscription. */
  onOutput?: (terminalId: string, bytes: Uint8Array) => void
  /** Command-scoped native stream frames for durable read-only tool bubbles. */
  onCommandFrame?: (frame: { terminalId: string; commandId: number;
    bytes: Uint8Array; completed: boolean }) => void
  /** Legacy, non-TUI observers can still attach to the native stream. */
  displayBuffer?: MutableTerminalDisplayBuffer
  onError: (error: HHError) => void
}): TerminalBridge {
  const endpoint = terminalEndpoint(options.ownerId)
  const commandAddress = `terminal.${options.ownerId}.commands`
  let alive = false
  let streaming: TerminalHubConnection | null = null
  let selected: string | null = null
  let commandQueue: Promise<void> = Promise.resolve()
  // Native input is never sent before the live output address has acknowledged
  // subscription. Otherwise fast input can produce bytes before
  // a subscriber exists, which are intentionally not replayed by LiveStream.
  let streamConnected = false
  const streamWaiters = new Set<() => void>()
  const wakeStreamWaiters = (): void => {
    for (const wake of streamWaiters) wake()
    streamWaiters.clear()
  }
  const awaitStream = async (): Promise<void> => {
    for (;;) {
      if (!alive || streamConnected) break
      await new Promise<void>(complete => { streamWaiters.add(complete) })
    }
  }
  let lastStatus = ""
  let runtimeSeen = false
  let lastError = ""
  const metadata = new Set<string>()
  const report = (error: HHError): void => {
    if (!alive) return
    // Deduplication must never stringify an HHError as [object Object].
    // Preserve the six-field payload passed to onError unchanged.
    let key = `${error.source}\0${error.operation}\0${error.type}\0${error.message}`
    try { key = JSON.stringify(error) ?? key }
    catch { /* Retain the structured identity when data is not JSON-safe. */ }
    if (lastError === key) return
    lastError = key
    options.onError(error)
  }

  const sendPlan = async (plan: Packet): Promise<unknown> => {
    try {
      const connection = await options.connectHub(endpoint, await binaryPath(options.runtimePath))
      try {
        const replyAddress = `terminal.${options.ownerId}.reply.${crypto.randomUUID()}`
        const handle = await connection.register(replyAddress)
        const requestId = crypto.randomUUID()
        const timeoutMs = await configuredTimeoutMs(options.runtimePath)
        await connection.send(commandAddress, encodePacket({
          version: 1, owner_id: options.ownerId,
          workspace: options.workspace, runtime_path: options.runtimePath,
          conversation_db_path: options.conversationDbPath,
          timeout_ms: timeoutMs, network: options.networkAccess(), plan,
          reply_address: replyAddress, request_id: requestId,
        }), replyAddress)
        let reply: unknown
        for (;;) {
          const received = await connection.receive(handle)
          if (checkDelivery(received, "terminal_command")) continue
          reply = decodePacket(received.payload)
          break
        }
        if (!object(reply) || typeof reply.ok !== "boolean" || reply.request_id !== requestId) {
          throw terminalBridgeError("receive_command", "protocol_error",
            "Terminal runtime returned an invalid or uncorrelated response",
            [{ endpoint, operation: plan.operation, expected_request_id: requestId,
              actual_request_id: object(reply) ? reply.request_id : null }])
        }
        if (!reply.ok) {
          if (options.isError(reply.error)) throw reply.error
          throw terminalBridgeError("receive_command", "protocol_error",
            "Terminal runtime returned an invalid HHError", [{ endpoint, operation: plan.operation }])
        }
        return reply.value
      } finally {
        connection.close()
      }
    } catch (cause) {
      throw normalizeTerminalError(cause, "terminal_command", endpoint, options.normalizeError)
    }
  }

  const refresh = async (): Promise<void> => {
    const packet = await sendPlan({ operation: "terminal_list" })
    if (!object(packet) || !Array.isArray(packet.terminals))
      throw terminalBridgeError("terminal_list", "protocol_error",
        "TerminalList returned invalid terminal metadata", [{ endpoint }])
    const terminals: TerminalInfo[] = packet.terminals.map(item => {
      if (!object(item) || typeof item.terminalId !== "string"
        || (item.status !== "starting" && item.status !== "running"
          && item.status !== "exited" && item.status !== "failed"
          && item.status !== "killed")) throw terminalBridgeError(
          "terminal_list", "protocol_error", "Invalid terminal entry", [{ endpoint }])
      return {
        terminalId: item.terminalId,
        status: item.status,
        ...(typeof item.pid === "number" ? { pid: item.pid } : {}),
      }
    })
    const signature = JSON.stringify(terminals)
    runtimeSeen = true
    if (signature !== lastStatus) {
      lastStatus = signature
      lastError = ""
      metadata.clear()
      for (const term of terminals) metadata.add(term.terminalId)
      options.displayBuffer?.push({ type: "replace", terminals })
    }
  }

  // One ordered queue for native raw input, independent of ChatContainer Send.
  const requests: TerminalRequestBuffer = { push(request) {
    if (request.type === "attach") { selected = request.terminalId; return }
    if (request.type === "detach") {
      if (selected === request.terminalId) selected = null
      return
    }
    const operation = request.type === "input"
      ? { operation: "terminal_command", action: "input",
          // cbor-x tags Uint8Array as CBOR typed-array tag 64, which the
          // strict native nlohmann CBOR decoder rejects. Numeric bytes are
          // untagged and lossless across both IPC implementations.
          terminalId: request.terminalId, bytes: Array.from(request.bytes) }
      : { operation: "terminal_command", action: "resize",
          terminalId: request.terminalId, columns: request.columns, rows: request.rows }
    commandQueue = commandQueue.then(async () => {
      if (!alive || !metadata.has(request.terminalId)) return undefined
      await awaitStream()
      if (!alive || !metadata.has(request.terminalId)) return undefined
      await sendPlan(operation)
      return undefined
    }).catch(cause => report(normalizeTerminalError(cause, "terminal_input", endpoint, options.normalizeError)))
  } }

  const streamLoop = async (): Promise<void> => {
    for (;;) {
      if (!alive) break
      try {
        const connection = await options.connectHub(endpoint, await binaryPath(options.runtimePath))
        streaming = connection
        const unique = crypto.randomUUID()
        const streamAddress = `terminal.${options.ownerId}.stream.${unique}`
        const replyAddress = `terminal.${options.ownerId}.reply.${unique}`
        const streamHandle = await connection.register(streamAddress)
        const replyHandle = await connection.register(replyAddress)
        const requestId = crypto.randomUUID()
        await connection.send(commandAddress, encodePacket({
          version: 1, operation: "subscribe", owner_id: options.ownerId,
          stream_address: streamAddress, reply_address: replyAddress, request_id: requestId,
        }), replyAddress)
        for (;;) {
          const received = await connection.receive(replyHandle)
          if (checkDelivery(received, "terminal_subscribe")) continue
          const acknowledgement = decodePacket(received.payload)
          if (!object(acknowledgement) || acknowledgement.ok !== true
            || acknowledgement.request_id !== requestId) {
            const error = object(acknowledgement) ? acknowledgement.error : null
            if (options.isError(error)) throw error
            throw terminalBridgeError("terminal_subscribe", "protocol_error",
              "Invalid terminal subscription acknowledgement", [{ endpoint }])
          }
          break
        }
        for (;;) {
          if (!alive) break
          const received = await connection.receive(streamHandle)
          if (checkDelivery(received, "terminal_stream")) continue
          const packet = decodePacket(received.payload)
          if (!object(packet)) throw terminalBridgeError("terminal_stream", "protocol_error",
            "Invalid terminal stream frame", [{ endpoint }])
          if (packet.kind === "connected") {
            lastError = ""
            streamConnected = true
            wakeStreamWaiters()
          }
          if ((packet.kind === "output" || packet.kind === "completed")
            && typeof packet.terminalId === "string" && typeof packet.commandId === "number"
            && Number.isSafeInteger(packet.commandId) && packet.commandId > 0
            && packet.bytes instanceof Uint8Array) {
            options.onCommandFrame?.({ terminalId: packet.terminalId,
              commandId: packet.commandId, bytes: packet.bytes, completed: packet.kind === "completed" })
            // Native streaming remains supported without a mounted TUI panel.
            if (packet.kind === "output") options.onOutput?.(packet.terminalId, packet.bytes)
            if (packet.kind === "output" && packet.terminalId === selected) options.displayBuffer?.push({
              type: "output", terminalId: packet.terminalId, bytes: packet.bytes,
            })
          } else if (packet.kind === "overflow") {
            throw terminalBridgeError("terminal_stream", "stream_overflow",
              "Terminal live stream overflowed; reconnecting with a new stream",
              [{ endpoint }])
          }
        }
      } catch (cause) {
        const error = normalizeTerminalError(cause, "terminal_stream", endpoint, options.normalizeError)
        if (alive && runtimeSeen && !isMissingTerminalRuntime(error)) report(error)
      } finally {
        streaming?.close()
        streaming = null
        streamConnected = false
      }
      if (alive) await delay(900)
    }
  }
  const metadataLoop = async (): Promise<void> => {
    for (;;) {
      if (!alive) break
      try { await refresh() }
      catch (cause) {
        const error = normalizeTerminalError(cause, "terminal_list", endpoint, options.normalizeError)
        if (isMissingTerminalRuntime(error)) {
          // No daemon yet, or it was explicitly shut down. Clear any optional
          // native stream observer's stale metadata.
          if (runtimeSeen) {
            runtimeSeen = false
            lastStatus = ""
            metadata.clear()
            options.displayBuffer?.push({ type: "replace", terminals: [] })
          }
        } else report(error)
      }
      if (alive) await delay(750)
    }
  }
  return {
    requestBuffer: requests,
    start() {
      if (alive) return
      streamConnected = false
      alive = true
      void streamLoop()
      void metadataLoop()
    },
    stop() {
      alive = false
      streamConnected = false
      wakeStreamWaiters()
      streaming?.close()
      streaming = null
    },
    async shutdown() {
      // This is the Host's terminal owner teardown, not the end of a
      // model Send. Stop queuing UI input before requesting native cleanup.
      const operation = sendPlan({ operation: "terminal_shutdown" })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const value = await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(terminalBridgeError(
              "terminal_shutdown", "timeout", "Terminal cleanup acknowledgement timed out",
              [{ endpoint }])), 60000)
          }),
        ])
        if (!object(value) || value.stopped !== true)
          throw terminalBridgeError("terminal_shutdown", "protocol_error",
            "Terminal runtime did not confirm cleanup", [{ endpoint }])
      } catch (cause) {
        const error = normalizeTerminalError(cause, "terminal_shutdown", endpoint, options.normalizeError)
        // TerminalRun may never have been called; no daemon and no log
        // directory to tear down is a successful no-op.
        if (!isMissingTerminalRuntime(error)) throw error
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}
