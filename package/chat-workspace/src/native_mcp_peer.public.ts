import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { HubChannel } from "../../../lib/message_hub/ts/hub-channel.js"
import { decodeWire, encodeWire, object } from "../../desktop_protocol/src/protocol.public.js"
import { mcpError } from "../../../lib/mcp-workspace/index.js"

export type McpPeer = {
  route: { endpoint: string; address: string }
  request(method: string, input?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  close(): Promise<void>
}
export async function startMcpPeer(input: { endpoint: string; executable: string; hubExecutable?: string;
  arguments?: string[]; sandbox?: { workspace: string; read_execute_roots: string[]; network: "none" | "internet_client";
    deny_write_paths?: string[] }; onEvent(event: Record<string, unknown>): void; onError(error: HHError): void }): Promise<McpPeer> {
  const identity = randomUUID(), address = `mcp.${identity}.commands`, events = `mcp.${identity}.events`
  const hub = await HubChannel.connect(input.endpoint, input.hubExecutable ?? input.executable)
  let handle: string
  try { handle = await hub.register(events) } catch (cause) { hub.close(); throw cause }
  let closing = false, diagnostics = "", sequence = 0, serviceExited = false
  let terminalError: HHError | undefined
  let readyResolve!: () => void, readyReject!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>()
  const fail = (cause: unknown) => {
    const error = normalize_error(cause, { source: "desktop_mcp", operation: "service" })
    terminalError ??= error
    readyReject(error)
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(error) }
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
        pending.delete(decoded.id); clearTimeout(waiter.timer)
        if (result.error === null) waiter.resolve(result.value)
        else waiter.reject(result.error)
      }
    }
  })().catch(cause => { if (!closing) fail(cause) })
  const child = spawn(input.executable, [...(input.arguments ?? ["--", "mcp_client_runtime"]),
    input.endpoint, address, events, identity, "2", ...(input.sandbox ? [JSON.stringify(input.sandbox)] : [])],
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
  const startup = setTimeout(() => fail(mcpError("startup", "Native MCP service did not report ready")), 15000)
  try { await ready }
  catch (cause) {
    closing = true
    // No commands are sent before ready; only this owned, uninitialized
    // service process can be stopped here (it owns no external connections).
    if (child.exitCode === null) child.kill()
    hub.close(); await Promise.all([reader, exited]); throw cause
  } finally { clearTimeout(startup) }
  const request = async (method: string, fields: Record<string, unknown> = {}, timeoutMs = 120000): Promise<unknown> => {
    if (terminalError) throw terminalError
    const id = `${identity}.${++sequence}`
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(mcpError(method, "MCP service response timed out", [{ id }])) }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
    })
    try { await hub.send(address, encodeWire({ version: 1, id, method, reply_address: events, ...fields }), events) }
    catch (cause) { const waiter = pending.get(id); if (waiter) { pending.delete(id); clearTimeout(waiter.timer); waiter.reject(cause) } }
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
        for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(mcpError("close", "MCP service closed")) }
        pending.clear()
      }
    },
  }
}
