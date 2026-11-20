import { randomUUID } from "node:crypto"
import { normalize_error, is_hh_error, mcpError } from "./error.shared_leaf.js"
import { object } from "./record.shared_leaf.js"
import type { McpDependencies, McpManager, McpManagerOptions } from "./api.js";
import type { McpCreate } from "./mcp.types.contract.js";
import { validateLocal } from "./validation.js"
import { createMcpEntry, mcpItems, readMcpConfig, writeMcpConfig } from "./mcp_store.js"

export { mcpError } from "./error.shared_leaf.js"

export async function createMcpManager(input: McpManagerOptions, dependencies: McpDependencies = {}): Promise<McpManager> {
  try { return await openManager(input, dependencies) }
  catch (cause) { throw normalize_error(cause, { source: "desktop_mcp", operation: "open" }) }
}

async function openManager(input: McpManagerOptions, dependencies: McpDependencies): Promise<McpManager> {
  if (!object(input) || typeof input.onCatalog !== "function" || typeof input.onError !== "function")
    throw mcpError("open", "MCP callbacks must have an explicit owner")
  // Select only data fields. Destructuring method callbacks would extract
  // unbound functions and obscure the caller-owned observer contract.
  const options = { path: input.path, endpoint: input.endpoint, executable: input.executable,
    ...(input.hubExecutable === undefined ? {} : { hubExecutable: input.hubExecutable }),
    ...(input.arguments === undefined ? {} : { arguments: input.arguments }) }
  validateLocal("open", options)
  const connected = new Set<string>(), generations = new Map<string, string>()
  let document = await readMcpConfig(input.path)
  let tail = Promise.resolve(), closing = false, closed = false, revision = 0
  let closeTask: Promise<void> | undefined
  const snapshot = () => ({ revision, servers: mcpItems(document, connected) })
  const publish = () => { revision++; const value = snapshot(); input.onCatalog(value.servers, value.revision) }
  if (!dependencies.startPeer) throw mcpError("open", "MCP requires a caller-owned native peer factory")
  const peer = await dependencies.startPeer({ ...input, onEvent(event) {
    if (closing) return
    if (event.type === "error") {
      if (!is_hh_error(event.error)) input.onError(mcpError("receive", "MCP service returned an invalid error", [event]))
      else input.onError(event.error)
    } else if (event.type === "closed") { connected.clear(); generations.clear(); publish() }
    else if (event.type === "state" && object(event.server)) {
      const server = event.server
      if (typeof server.id !== "string" || typeof server.connected !== "boolean" || typeof server.generation !== "string") {
        input.onError(mcpError("receive", "Invalid MCP connection state", [event])); return
      }
      const priorConnected = connected.has(server.id), priorGeneration = generations.get(server.id)
      if (server.connected) { generations.set(server.id, server.generation); connected.add(server.id) }
      else if (!generations.has(server.id) || generations.get(server.id) === server.generation) connected.delete(server.id)
      if (priorConnected !== connected.has(server.id) || priorGeneration !== generations.get(server.id)) publish()
    }
  } })
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(mcpError("request", "MCP manager is closing"))
    const task = tail.then(operation).catch(cause => {
      throw normalize_error(cause, { source: "desktop_mcp", operation: "request" })
    })
    tail = task.then(() => undefined, () => undefined)
    return task
  }
  const connection = async (id: string, selected: boolean) => {
    validateLocal("connect", { mcpId: id, connected: selected })
    document = await readMcpConfig(input.path)
    const entry = document.mcpServers[id]
    if (!Object.hasOwn(document.mcpServers, id) || !entry) throw mcpError("connect", "MCP is not configured", [{ server_id: id }])
    const wasConnected = connected.has(id)
    const result = await peer.request(selected ? "connect" : "disconnect", { server_id: id, ...(selected ? { entry } : {}) })
    if (!object(result) || result.connected !== selected) throw mcpError("connect", "MCP service did not confirm connection state", [result])
    if (selected) connected.add(id); else connected.delete(id)
    document.mcpServers[id] = { ...entry, connected: selected }
    try { await writeMcpConfig(input.path, document) }
    catch (cause) {
      if (selected && !wasConnected) {
        try { await peer.request("disconnect", { server_id: id }); connected.delete(id) }
        catch (cleanup) { throw { ...mcpError("connect", "MCP config commit and rollback failed"), causes: [
          normalize_error(cause, { source: "desktop_mcp", operation: "write_config" }),
          normalize_error(cleanup, { source: "desktop_mcp", operation: "rollback" }),
        ] } }
      }
      publish(); throw cause
    }
    publish(); return snapshot()
  }
  let restored = false
  const restore = () => serialize(async () => {
    if (restored) return
    restored = true
    // A previously saved connection choice authorizes one startup attempt,
    // never a retry loop. Newly created entries always have connected=false.
    for (const [id, entry] of Object.entries(document.mcpServers)) if (entry.connected === true) {
      try { await connection(id, true) }
      catch (cause) { input.onError(normalize_error(cause, { source: "desktop_mcp", operation: "restore_connection" })) }
    }
  })
  try { publish() }
  catch (cause) {
    closing = true
    try { await peer.close() }
    catch (cleanup) { throw { ...mcpError("open", "MCP observer and peer cleanup failed"), causes: [
      normalize_error(cause, { source: "desktop_mcp", operation: "publish" }),
      normalize_error(cleanup, { source: "desktop_mcp", operation: "close" }),
    ] } }
    throw cause
  }
  return {
    restore, route: peer.route,
    list: () => serialize(async () => { document = await readMcpConfig(input.path); revision++; return snapshot() }),
    create: (server: McpCreate) => serialize(async () => {
      validateLocal("create", { server })
      document = await readMcpConfig(input.path)
      if (Object.values(document.mcpServers).some(entry => entry.name === server.name.trim())) throw mcpError("create", "MCP name already exists")
      const id = randomUUID()
      document.mcpServers[id] = createMcpEntry(server)
      await writeMcpConfig(input.path, document)
      publish(); return snapshot()
    }),
    connect: (id: string, selected: boolean) => serialize(() => connection(id, selected)),
    async close() {
      if (closed) return
      closing = true
      closeTask ??= (async () => {
        await tail
        try { await peer.close(); closed = true }
        catch (cause) { throw normalize_error(cause, { source: "desktop_mcp", operation: "close" }) }
      })()
      try { await closeTask }
      catch (cause) { closeTask = undefined; throw cause }
    },
  }
}
