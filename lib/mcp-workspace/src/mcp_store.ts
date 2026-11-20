import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { parse, stringify } from "smol-toml"
import { normalize_error, mcpError } from "./error.shared_leaf.js"
import { object } from "./record.shared_leaf.js";
import type { McpCreate, McpServer } from "./mcp.types.contract.js";
import type { McpDocument } from "./mcp_store.contract.js";


export type { McpDocument } from "./mcp_store.contract.js";
// Native MCP uses this only while establishing the connection/handshake.
// Tool execution has no Harness-imposed deadline; Session V2 owns result waiting.
const connectionTimeoutMs = 30_000
export { mcpError } from "./error.shared_leaf.js"
export async function readMcpConfig(path: string): Promise<McpDocument> {
  let text: string
  try { text = await readFile(path, "utf8") }
  catch (cause) {
    if (object(cause) && cause.code === "ENOENT") return { mcpServers: {} }
    throw normalize_error(cause, { source: "desktop_mcp", operation: "read_config", data: [{ path }] })
  }
  try {
    const document = parse(text)
    const entries: unknown = document.mcpServers ?? {}
    if (!object(entries)) throw mcpError("read_config", "mcpServers must be a TOML table", [{ path }])
    const servers: Record<string, Record<string, unknown>> = {}
    for (const [id, entry] of Object.entries(entries)) {
      if (!id || id.length > 160 || !object(entry)
        || (entry.connected !== undefined && typeof entry.connected !== "boolean")
        || (entry.name !== undefined && typeof entry.name !== "string")
        || (entry.description !== undefined && typeof entry.description !== "string"))
        throw mcpError("read_config", "Invalid MCP entry or connection choice", [{ path, server_id: id }])
      Object.defineProperty(servers, id, { value: entry, enumerable: true, configurable: true, writable: true })
    }
    return { ...document, mcpServers: servers }
  } catch (cause) { throw normalize_error(cause, { source: "desktop_mcp", operation: "read_config", data: [{ path }] }) }
}
export async function writeMcpConfig(path: string, document: McpDocument): Promise<void> {
  const temporary = join(dirname(path), `.mcp-${randomUUID()}.tmp`)
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temporary, stringify(document), { encoding: "utf8", flag: "wx" })
    await rename(temporary, path)
  } catch (cause) {
    const original = normalize_error(cause, { source: "desktop_mcp", operation: "write_config", data: [{ path }] })
    try { await unlink(temporary) }
    catch (cleanup) {
      if (!(object(cleanup) && cleanup.code === "ENOENT")) throw { ...mcpError("write_config", "MCP write and temporary-file cleanup failed"),
        causes: [original, normalize_error(cleanup, { source: "desktop_mcp", operation: "cleanup_config", data: [{ path: temporary }] })] }
    }
    throw original
  }
}
function validHostedTunnelBaseUrl(base: string): boolean {
  if (!base.startsWith("https://")) return false
  for (const character of base)
    if (character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127
      || "?#\\@".includes(character)) return false
  try {
    const url = new URL(base)
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return false
    const rawPath = base.slice("https://".length).replace(/^[^/]*/, "")
    return !rawPath.includes("%") && !rawPath.split("/").some(segment => segment === "." || segment === "..")
  } catch { return false }
}
function validTunnelId(id: string): boolean {
  return id !== "." && id !== ".." && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id)
}
function validTunnelUrlTemplate(template: string, tunnelId: string): boolean {
  const placeholder = "{tunnel_id}"
  const pathStart = template.indexOf("/", "https://".length)
  if (template.split(placeholder).length !== 2 || pathStart < 0
    || template.indexOf(placeholder) <= pathStart) return false
  return validHostedTunnelBaseUrl(template.replace(placeholder, tunnelId))
}
export function createMcpEntry(input: McpCreate): Record<string, unknown> {
  if (input.connection.kind === "stdio") {
    const { command, args, cwd, env } = input.connection
    if (!command.trim() || command.includes("\0") || !Array.isArray(args)
      || !args.every(arg => typeof arg === "string" && !arg.includes("\0"))
      || cwd !== undefined && (!cwd.trim() || cwd.includes("\0"))
      || env !== undefined && (!object(env) || !Object.entries(env).every(([key, value]) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !["__proto__", "constructor", "prototype"].includes(key)
        && typeof value === "string" && !value.includes("\0")))
      || input.authentication !== "none" || !["2025-11-25", "2026-07-28"].includes(input.protocolVersion))
      throw mcpError("create", "Invalid stdio MCP executable, arguments, environment or protocol")
    return { type: "stdio", command: command.trim(), args,
      ...(cwd === undefined ? {} : { cwd: cwd.trim() }),
      ...(env === undefined ? {} : { env }),
      name: input.name.trim(), description: input.description.trim(),
      protocol_version: input.protocolVersion, timeout_ms: connectionTimeoutMs, connected: false }
  }
  if (input.connection.kind === "tunnel") {
    const { tunnelId, endpointUrlTemplate } = input.connection
    if (input.authentication !== "none" || !["2025-11-25", "2026-07-28"].includes(input.protocolVersion)
      || !validTunnelId(tunnelId) || !validTunnelUrlTemplate(endpointUrlTemplate, tunnelId))
      throw mcpError("create", "Invalid tunnel ID or HTTPS MCP endpoint URL template")
    // The native client derives the destination only from the explicit URL template.
    return { type: "http", tunnel_id: tunnelId, tunnel_url_template: endpointUrlTemplate,
      name: input.name.trim(), description: input.description.trim(),
      connection_kind: "tunnel", protocol_version: input.protocolVersion,
      timeout_ms: connectionTimeoutMs, connected: false }
  }
  let url: URL
  try { url = new URL(input.connection.url) }
  catch (cause) { throw normalize_error(cause, { source: "desktop_mcp", operation: "create", data: [{ field: "connection.url" }] }) }
  if (!["http:", "https:"].includes(url.protocol) || input.authentication !== "none"
    || input.connection.kind !== "server_url"
    || !["2025-11-25", "2026-07-28"].includes(input.protocolVersion))
    throw mcpError("create", "Unsupported MCP transport, authentication or protocol")
  return { type: "http", url: input.connection.url, name: input.name.trim(), description: input.description.trim(),
    connection_kind: input.connection.kind, protocol_version: input.protocolVersion, timeout_ms: connectionTimeoutMs, connected: false }
}
export function mcpItems(document: McpDocument, connected: ReadonlySet<string>): McpServer[] {
  return Object.entries(document.mcpServers).map(([id, entry]) => ({ id,
    name: typeof entry.name === "string" ? entry.name : id,
    description: typeof entry.description === "string" ? entry.description : "",
    connected: connected.has(id) }))
}
