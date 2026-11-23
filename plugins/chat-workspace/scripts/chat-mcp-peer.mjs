/** Original native MCP Hub exchange, composed by the physical Chat process.
 * The Root-owned MCP endpoint is never forwarded to local tool executors. */
import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { HubChannel } from "@hh/message-hub/channel"
import { decodeWire, encodeWire } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { mcpError } from "@hh/mcp-workspace"

const object = value => value !== null && typeof value === "object" && !Array.isArray(value)

export async function startChatMcpPeer(input) {
  const identity = randomUUID()
  const address = `mcp.${identity}.commands`
  const events = `mcp.${identity}.events`
  const hub = await HubChannel.connect(input.endpoint, input.hubExecutable ?? input.executable)
  let handle
  try { handle = await hub.register(events) }
  catch (cause) { hub.close(); throw cause }
  let closing = false, diagnostics = "", sequence = 0, serviceExited = false
  let terminalError
  let readyResolve, readyReject
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  const pending = new Map()
  const fail = cause => {
    const issue = normalize_error(cause, { source: "desktop_mcp", operation: "service" })
    terminalError ??= issue
    readyReject(issue)
    for (const waiter of pending.values()) waiter.reject(issue)
    pending.clear()
    if (!closing) input.onError(issue)
  }
  const reader = (async () => {
    for (;;) {
      const packet = await hub.receive(handle)
      if (packet.kind === "receipt") {
        if (packet.status !== "accepted" && packet.status !== "delivered")
          fail(mcpError("delivery", "MCP Hub delivery failed",
            [{ status: packet.status, message_id: packet.message_id }]))
        continue
      }
      const decoded = decodeWire(packet.payload)
      if (!object(decoded) || decoded.version !== 1)
        throw mcpError("receive", "Invalid MCP Hub envelope")
      if (object(decoded.event)) {
        if (decoded.event.type === "ready") readyResolve()
        else input.onEvent(decoded.event)
        continue
      }
      if (typeof decoded.id !== "string" || !object(decoded.result))
        throw mcpError("receive", "Invalid MCP result envelope")
      const result = decoded.result, waiter = pending.get(decoded.id)
      if (!(result.error === null || result.value === null && is_hh_error(result.error))
        || !Object.hasOwn(result, "value"))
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
  child.stderr?.on("data", data => { diagnostics = (diagnostics + data.toString()).slice(-65536) })
  const exited = new Promise(resolve => {
    child.once("error", cause => { serviceExited = true; fail(cause); resolve() })
    child.once("close", (code, signal) => {
      serviceExited = true
      if (!closing) {
        const causes = []
        for (const line of diagnostics.split(/\r?\n/)) {
          try {
            const value = JSON.parse(line)
            if (is_hh_error(value)) causes.push(value)
          } catch { /* Original diagnostic text remains available below. */ }
        }
        fail({ ...mcpError("service_exit", "Native MCP service exited",
          [{ code, signal, diagnostics }]), causes })
        input.onEvent({ type: "closed" })
      }
      resolve()
    })
  })
  const startup = setTimeout(() =>
    fail(mcpError("startup", "Native MCP service did not report ready")), 15000)
  try { await ready }
  catch (cause) {
    closing = true
    if (child.exitCode === null) child.kill()
    hub.close()
    await Promise.all([reader, exited])
    throw cause
  } finally { clearTimeout(startup) }
  const request = async (method, fields = {}) => {
    if (terminalError) throw terminalError
    const id = `${identity}.${++sequence}`
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
    try {
      await hub.send(address,
        encodeWire({ version: 1, id, method, reply_address: events, ...fields }), events)
    } catch (cause) {
      const waiter = pending.get(id)
      if (waiter) { pending.delete(id); waiter.reject(cause) }
    }
    return result
  }
  return {
    route: { endpoint: input.endpoint, address }, request,
    async close() {
      if (closing) return
      closing = true
      try {
        if (!serviceExited) {
          if (terminalError) {
            await hub.send(address, encodeWire({ version: 1, id: `${identity}.shutdown`,
              method: "shutdown", reply_address: events }), events)
            await exited
            throw terminalError
          }
          await request("shutdown")
          await exited
        }
      } finally {
        closing = true
        hub.close()
        await reader
        for (const waiter of pending.values())
          waiter.reject(mcpError("close", "MCP service closed"))
        pending.clear()
      }
    },
  }
}
