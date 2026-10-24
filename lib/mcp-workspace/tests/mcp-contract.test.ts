import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { isRequest, object, type McpCreate } from "../../../package/desktop_protocol/src/protocol.public.js"
import { createMcpEntry } from "../src/mcp_store.js"

test("MCP panel requests cross the neutral Desktop wire without UI imports", () => {
  expect(isRequest({ method: "mcp_list" })).toBe(true)
  expect(isRequest({ method: "mcp_connect", mcpId: "one", connected: true })).toBe(true)
  expect(isRequest({ method: "mcp_connect", mcpId: "one", connected: "true" })).toBe(false)
  const server: McpCreate = { name: "Fixture", description: "", authentication: "none", protocolVersion: "2025-11-25",
    connection: { kind: "server_url", url: "http://127.0.0.1/mcp" } }
  expect(isRequest({ method: "mcp_create", server })).toBe(true)
  expect(isRequest({ method: "mcp_create", server: { ...server, authentication: "guess" } })).toBe(false)
  const tunnelId = "custom-Vendor.ID_42"
  const tunnel: McpCreate = { ...server,
    connection: { kind: "tunnel", tunnelId, endpointUrlTemplate: "https://mcp.example.test/rollout/{tunnel_id}/mcp" } }
  expect(isRequest({ method: "mcp_create", server: tunnel })).toBe(true)
  expect(createMcpEntry(tunnel)).toMatchObject({ type: "http", connection_kind: "tunnel",
    tunnel_id: tunnelId, tunnel_url_template: "https://mcp.example.test/rollout/{tunnel_id}/mcp",
    connected: false, protocol_version: "2025-11-25" })
  expect(createMcpEntry(tunnel)).not.toHaveProperty("url")
  expect(isRequest({ method: "mcp_create", server: { ...tunnel,
    connection: { kind: "tunnel", url: "https://mcp.example.test/mcp" } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...tunnel,
    connection: { kind: "tunnel", tunnelId: "bad/id", endpointUrlTemplate: "https://mcp.example.test/{tunnel_id}" } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...tunnel,
    connection: { kind: "tunnel", tunnelId, endpointUrlTemplate: "http://mcp.example.test/{tunnel_id}" } } })).toBe(false)
  expect(() => createMcpEntry({ ...tunnel, connection: { kind: "tunnel", tunnelId,
    endpointUrlTemplate: "https://mcp.example.test/../{tunnel_id}" } })).toThrow()
  expect(() => createMcpEntry({ ...tunnel, connection: { kind: "tunnel", tunnelId,
    endpointUrlTemplate: "https://other.example@evil.example/{tunnel_id}" } })).toThrow()
  expect(() => createMcpEntry({ ...tunnel, connection: { kind: "tunnel", tunnelId,
    endpointUrlTemplate: "https://mcp.example.test/mcp" } })).toThrow()
  const stdio: McpCreate = { ...server, connection: { kind: "stdio", command: "C:/Tools/mcp server.exe",
    args: ["--config", "C:/path with spaces/config.json"], cwd: "D:/repo", env: { LOG_LEVEL: "debug" } } }
  expect(isRequest({ method: "mcp_create", server: stdio })).toBe(true)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, command: " " } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, args: "--config" } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, args: [3] } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, cwd: 42 } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, env: { 'BAD-KEY': 'value' } } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, env: { VALID: 3 } } } })).toBe(false)
  expect(isRequest({ method: "mcp_create", server: { ...stdio, connection: { ...stdio.connection, url: "http://localhost/mcp" } } })).toBe(false)
  expect(createMcpEntry(stdio)).toMatchObject({ type: "stdio", command: "C:/Tools/mcp server.exe",
    args: ["--config", "C:/path with spaces/config.json"], cwd: "D:/repo", env: { LOG_LEVEL: "debug" },
    connected: false, protocol_version: "2025-11-25" })
})

test("bootstrap MCP tools list connections and defer definitions until explicit load", () => {
  const definitions: unknown = JSON.parse(readFileSync(new URL("../../../package/tools/src/tool_definitions.json", import.meta.url), "utf8"))
  if (!Array.isArray(definitions)) throw new Error("Missing bootstrap definitions")
  const parameters = (name: string) => {
    const item: unknown = definitions.find((candidate: unknown) => object(candidate) && object(candidate.function) && candidate.function.name === name)
    if (!object(item) || !object(item.function) || !object(item.function.parameters)) throw new Error("Missing MCP schema")
    return item.function.parameters
  }
  const list = parameters("ListMcp"), load = parameters("LoadMcp")
  expect(list.additionalProperties).toBe(false)
  expect(load.required).toEqual(["servers"])
  if (!object(load.properties)) throw new Error("Missing MCP properties")
  expect(load.properties.servers).toMatchObject({ minItems: 1, uniqueItems: true })
})
