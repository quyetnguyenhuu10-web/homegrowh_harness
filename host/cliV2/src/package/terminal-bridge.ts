import { connect, type IpcConnection } from "@hh/ipc-client"
import type { HHError } from "@hh/plugin-loader"
import {
  is_hh_error, isMissingTerminalRuntime, normalizeTerminalError, terminalBridgeError,
} from "./terminal-errors.js"
import type {
  MutableTerminalDisplayBuffer, TerminalInfo, TerminalRequestBuffer,
} from "../../../../plugins/tui/src/terminal/types.js"
import { createTerminalRequestBuffer } from "../../../../plugins/tui/src/terminal/buffers.js"

export type TerminalBridge = {
  requestBuffer: TerminalRequestBuffer
  start(): void
  stop(): void
}

type Packet = Record<string, unknown>
const object = (value: unknown): value is Packet =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Host-only IPC bridge. No Session API, Send buffer, UI output history or DB. */
export function createTerminalBridge(options: {
  ownerId: string
  workspace: string
  runtimePath: string
  networkAccess: () => "none" | "internet_client"
  displayBuffer: MutableTerminalDisplayBuffer
  onError: (error: HHError) => void
}): TerminalBridge {
  const endpoint = `hh-terminal-v2-${options.ownerId}`
  let alive = false
  let streaming: IpcConnection | null = null
  let selected: string | null = null
  let commandQueue: Promise<void> = Promise.resolve()
  let lastStatus = ""
  let runtimeSeen = false
  let lastError = ""
  const metadata = new Set<string>()
  const report = (error: HHError): void => {
    if (!alive) return
    let key: string
    try { key = JSON.stringify(error) || String(error) }
    catch { key = String(error) }
    if (lastError === key) return
    lastError = key
    options.onError(error)
  }

  const sendPlan = async (plan: Packet): Promise<unknown> => {
    try {
      const connection = await connect(endpoint)
      try {
        await connection.send({
          version: 1, owner_id: options.ownerId,
          workspace: options.workspace, runtime_path: options.runtimePath,
          timeout_ms: 10000, network: options.networkAccess(), plan,
        })
        const reply = await connection.receive()
        if (!object(reply) || typeof reply.ok !== "boolean") {
          throw terminalBridgeError("receive_command", "protocol_error",
            "Terminal runtime returned an invalid response", [{ endpoint, operation: plan.operation }])
        }
        if (!reply.ok) {
          if (is_hh_error(reply.error)) throw reply.error
          throw terminalBridgeError("receive_command", "protocol_error",
            "Terminal runtime returned an invalid HHError", [{ endpoint, operation: plan.operation }])
        }
        return reply.value
      } finally {
        connection.closeTransport()
      }
    } catch (cause) {
      throw normalizeTerminalError(cause, "terminal_command", endpoint)
    }
  }

  const refresh = async (): Promise<void> => {
    const packet = await sendPlan({ operation: "terminal_list" })
    if (!object(packet) || !Array.isArray(packet.terminals))
      throw terminalBridgeError("terminal_list", "protocol_error",
        "TerminalList returned invalid terminal metadata", [{ endpoint }])
    const terminals: TerminalInfo[] = packet.terminals.map(item => {
      if (!object(item) || typeof item.terminalId !== "string"
        || typeof item.status !== "string") throw terminalBridgeError(
          "terminal_list", "protocol_error", "Invalid terminal entry", [{ endpoint }])
      return {
        terminalId: item.terminalId,
        status: item.status as TerminalInfo["status"],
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
      options.displayBuffer.push({ type: "replace", terminals })
    }
  }

  // One ordered queue for raw keyboard bytes. Never dispatch terminal input
  // through the ChatContainer Send/request processing path.
  const requests = createTerminalRequestBuffer(request => {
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
      if (!alive || !metadata.has(request.terminalId)) return
      await sendPlan(operation)
    }).catch(cause => report(normalizeTerminalError(cause, "terminal_input", endpoint)))
  })

  const streamLoop = async (): Promise<void> => {
    while (alive) {
      try {
        const connection = await connect(endpoint + "-events")
        streaming = connection
        await connection.send({
          version: 1, operation: "subscribe", owner_id: options.ownerId,
        })
        for (;;) {
          if (!alive) break
          const packet = await connection.receive()
          if (packet === null) break
          if (!object(packet)) throw terminalBridgeError("terminal_stream", "protocol_error",
            "Invalid terminal stream frame", [{ endpoint: endpoint + "-events" }])
          if (packet.kind === "connected") lastError = ""
          if (packet.kind === "output" && typeof packet.terminalId === "string"
            && packet.terminalId === selected && packet.bytes instanceof Uint8Array) {
            options.displayBuffer.push({
              type: "output", terminalId: packet.terminalId, bytes: packet.bytes,
            })
          } else if (packet.kind === "overflow") {
            throw terminalBridgeError("terminal_stream", "stream_overflow",
              "Terminal live stream overflowed; reconnecting with a new stream",
              [{ endpoint: endpoint + "-events" }])
          }
        }
      } catch (cause) {
        const error = normalizeTerminalError(cause, "terminal_stream", endpoint + "-events")
        if (alive && runtimeSeen && !isMissingTerminalRuntime(error)) report(error)
      } finally {
        streaming?.closeTransport()
        streaming = null
      }
      if (alive) await delay(900)
    }
  }
  const metadataLoop = async (): Promise<void> => {
    while (alive) {
      try { await refresh() }
      catch (cause) {
        const error = normalizeTerminalError(cause, "terminal_list", endpoint)
        if (isMissingTerminalRuntime(error)) {
          // No daemon yet, or it was explicitly shut down. Neither state
          // should leave a stale, apparently running terminal in the UI.
          if (runtimeSeen) {
            runtimeSeen = false
            lastStatus = ""
            metadata.clear()
            options.displayBuffer.push({ type: "replace", terminals: [] })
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
      alive = true
      void streamLoop()
      void metadataLoop()
    },
    stop() {
      alive = false
      streaming?.closeTransport()
      streaming = null
    },
  }
}
