import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { resolve, join } from "node:path"
import { HubChannel } from "../../../lib/message_hub/ts/hub-channel.js"
import { startMcpPeer } from "../../../backend/src/runtime.public.js"
import { encodeWire, decodeWire } from "../src/protocol.public.js"
import { createMcpManager } from "../../../lib/mcp-workspace/index.js"
import { readMcpConfig, writeMcpConfig } from "../../../lib/mcp-workspace/src/mcp_store.js"
import { object } from "../../desktop_protocol/src/protocol.public.js"
const startTestPeer = (input: Omit<Parameters<typeof startMcpPeer>[0], "connectHub" | "wire">) =>
  startMcpPeer({ ...input, connectHub: HubChannel.connect,
    wire: { encode: encodeWire, decode: decodeWire, object } })
const root = resolve(import.meta.dir, "../../.."), executable = join(root, "executable/homegrowth_harness.exe")
const entry = { type: "stdio", command: join(root, "Debug/mcp_runtime_fixture.exe"),
  args: [], protocol_version: "2025-11-25", timeout_ms: 2000 }
async function rejected(promise: Promise<unknown>): Promise<unknown> { try { await promise } catch (cause) { return cause } throw new Error("Expected MCP failure") }
function records(value: unknown): Record<string, unknown>[] { if (!Array.isArray(value)) throw new Error("Expected array"); return value.map(record) }
function record(value: unknown): Record<string, unknown> { if (!object(value)) throw new Error("Expected object"); return value }

test("native MCP stdio: explicit servers, pagination, original errors and reconnect generation", async () => {
  const endpoint = String.raw`\\.\pipe\hh.mcp.stdio.${randomUUID()}`, events: Record<string, unknown>[] = [], failures: unknown[] = []
  const hub = await HubChannel.own(endpoint, executable)
  let peer: Awaited<ReturnType<typeof startMcpPeer>> | undefined
  try {
    peer = await startTestPeer({ endpoint, executable: join(root, "Debug/mcp_client_runtime.exe"), arguments: [], hubExecutable: executable,
      onEvent: event => events.push(event), onError: error => failures.push(error) })
    expect(await peer.request("list")).toEqual({ servers: [] })
    await peer.request("connect", { server_id: "a", entry: { ...entry, name: "Tên MCP A" } });
    await peer.request("connect", { server_id: "b", entry });
    const tools = record(await peer.request("tools", { server_id: "a" }))
    expect(tools.server_name).toBe("Tên MCP A")
    expect(tools.tools).toEqual([{ name: "echo", inputSchema: { type: "object" } }, { name: "second", inputSchema: { type: "object" } }])
    const a = await peer.request("call", { server_id: "a", generation: tools.generation, name: "echo", arguments: { text: "hello" } })
    expect(JSON.stringify(a)).toContain("hello")
    expect(JSON.stringify(a).match(/tools\/list/g)).toHaveLength(2)
    const protectedTarget = join(process.env.TEMP ?? "C:/Windows/Temp", `hh-mcp-sandbox-deny-${randomUUID()}.txt`)
    const outside = await peer.request("call", { server_id: "a", generation: tools.generation,
      name: "probe_write", arguments: { path: protectedTarget } })
    expect(JSON.stringify(outside)).toContain('\\"write_allowed\\":true')
    expect((await stat(protectedTarget)).size).toBeGreaterThan(0)
    await rm(protectedTarget, { force: true })
    const allowedTarget = join(root, ".verify-audit", `hh-mcp-sandbox-allow-${randomUUID()}.txt`)
    try {
      const inside = await peer.request("call", { server_id: "a", generation: tools.generation,
        name: "probe_write", arguments: { path: allowedTarget } })
      expect(JSON.stringify(inside)).toContain('\\"write_allowed\\":true')
      expect((await stat(allowedTarget)).size).toBeGreaterThan(0)
    } finally { await rm(allowedTarget, { force: true }) }
    const list = record(await peer.request("list")), b = records(list.servers).find(server => server.id === "b")!
    const unselected = await peer.request("call", { server_id: "b", generation: b.generation, name: "echo", arguments: {} })
    expect(JSON.stringify(unselected)).not.toContain("tools/list")
    let originalError: unknown
    try { await peer.request("call", { server_id: "a", generation: tools.generation, name: "failure", arguments: {} }) } catch (cause) { originalError = cause }
    expect(originalError).toMatchObject({ source: "mcp_server", type: "json_rpc_error", message: "original fixture error", data: [{ response: { error: { code: -32602, data: { retained: 42 } } } }] })
    await peer.request("disconnect", { server_id: "a" })
    expect(records(record(await peer.request("list")).servers).map(server => server.id)).toEqual(["b"])
    expect(await rejected(peer.request("tools", { server_id: "a" }))).toMatchObject({ type: "not_connected" })
    await peer.request("connect", { server_id: "a", entry: { ...entry, name: "Tên MCP A" } })
    expect(await rejected(peer.request("call", { server_id: "a", generation: tools.generation, name: "echo", arguments: {} }))).toMatchObject({ type: "stale_generation" })
    const script = join(root, "lib/mcp-client/tests/stdio_fixture.cmd")
    await peer.request("connect", { server_id: "script", entry: { ...entry, command: script,
      args: [entry.command, ""] } })
    const scriptTools = record(await peer.request("tools", { server_id: "script" }))
    expect(records(scriptTools.tools).map(tool => tool.name)).toEqual(["echo", "second"])
    await peer.request("disconnect", { server_id: "script" })
    expect(events.some(event => event.type === "error" && object(event.error) && event.error.message === "original fixture error")).toBe(true)
    for (const mode of ["repeat", "limit"]) {
      await peer.request("connect", { server_id: mode, entry: { ...entry, args: [mode] } })
      const paginationError = await rejected(peer.request("tools", { server_id: mode }))
      expect(paginationError).toMatchObject({ type: "protocol_error", operation: "tools/list",
        message: mode === "repeat" ? "Repeated MCP pagination cursor" : "MCP tool catalog exceeds 256 pages" })
      await peer.request("disconnect", { server_id: mode })
    }
    expect(failures).toEqual([])
  } finally { await peer?.close(); hub.close() }
}, 30000)

test("stdio starts without Host sandbox policy", async () => {
  const endpoint = String.raw`\\.\pipe\hh.mcp.stdio.${randomUUID()}`
  const hub = await HubChannel.own(endpoint, executable)
  let peer: Awaited<ReturnType<typeof startMcpPeer>> | undefined
  try {
    peer = await startTestPeer({ endpoint, executable: join(root, "Debug/mcp_client_runtime.exe"),
      arguments: [], hubExecutable: executable, onEvent() {}, onError() {} })
    expect(await peer.request("connect", { server_id: "direct", entry }))
      .toMatchObject({ id: "direct", connected: true })
    expect(record(await peer.request("list")).servers).toHaveLength(1)
  } finally { await peer?.close(); hub.close() }
}, 30000)

test("MCP connection timeout bounds handshake only, not an initialized tool call", async () => {
  const endpoint = String.raw`\\.\pipe\hh.mcp.slow-call.${randomUUID()}`
  const hub = await HubChannel.own(endpoint, executable)
  let peer: Awaited<ReturnType<typeof startMcpPeer>> | undefined
  try {
    peer = await startTestPeer({ endpoint, executable: join(root, "Debug/mcp_client_runtime.exe"),
      arguments: [], hubExecutable: executable, onEvent() {}, onError() {} })
    const slow = { ...entry, args: ["slow-call"], timeout_ms: 1000 }
    await peer.request("connect", { server_id: "slow", entry: slow })
    const catalog = record(await peer.request("tools", { server_id: "slow" }))
    const result = await peer.request("call", { server_id: "slow",
      generation: catalog.generation, name: "echo", arguments: { checked: true } })
    expect(JSON.stringify(result)).toContain("checked")
    expect(records(record(await peer.request("list")).servers).find(item => item.id === "slow"))
      .toMatchObject({ connected: true })
  } finally { await peer?.close(); hub.close() }
}, 15000)

test("MCP manager adds disconnected, commits connection choice and preserves unrelated TOML fields", async () => {
  const directory = await mkdtemp(join(root, ".verify-audit/mcp-stdio-manager-")), path = join(directory, "mcp.toml")
  const endpoint = String.raw`\\.\pipe\hh.mcp.stdio.${randomUUID()}`, errors: unknown[] = []
  const hub = await HubChannel.own(endpoint, executable)
  let manager: Awaited<ReturnType<typeof createMcpManager>> | undefined
  try {
    await writeMcpConfig(path, { note: "preserve", mcpServers: { stdio: { ...entry, connected: false } } })
    manager = await createMcpManager({ path, endpoint, executable: join(root, "Debug/mcp_client_runtime.exe"), arguments: [], hubExecutable: executable,
      onCatalog: () => {}, onError: error => errors.push(error) }, { startPeer: startTestPeer })
    const added = await manager.create({ name: "New", description: "", authentication: "none", protocolVersion: "2025-11-25", connection: { kind: "server_url", url: "http://127.0.0.1:1/mcp" } })
    expect(added.servers.every(server => !server.connected)).toBe(true)
    expect((await readMcpConfig(path)).mcpServers[added.servers[1].id].connected).toBe(false)
    expect((await manager.connect("stdio", true)).servers.find(server => server.id === "stdio")!.connected).toBe(true)
    expect((await readMcpConfig(path)).mcpServers.stdio.connected).toBe(true)
    expect((await manager.connect("stdio", false)).servers.find(server => server.id === "stdio")!.connected).toBe(false)
    expect((await readMcpConfig(path)).note).toBe("preserve")
    expect(errors).toEqual([])
  } finally { await manager?.close(); hub.close(); await rm(directory, { recursive: true, force: true }) }
}, 30000)

test("MCP UI stdio creation persists complete executable options and connects on explicit request", async () => {
  const directory = await mkdtemp(join(root, ".verify-audit/mcp-stdio-create-"))
  const path = join(directory, "mcp.toml"), endpoint = String.raw`\\.\pipe\hh.mcp.stdio.${randomUUID()}`
  const hub = await HubChannel.own(endpoint, executable)
  const errors: unknown[] = [], catalog: unknown[] = []
  let manager: Awaited<ReturnType<typeof createMcpManager>> | undefined
  try {
    manager = await createMcpManager({ path, endpoint, executable: join(root, "Debug/mcp_client_runtime.exe"),
      arguments: [], hubExecutable: executable, onCatalog: (servers) => catalog.push(servers), onError: error => errors.push(error) }, { startPeer: startTestPeer })
    const added = await manager.create({ name: "Code memory", description: "test", authentication: "none",
      protocolVersion: "2025-11-25", connection: { kind: "stdio", command: entry.command,
        args: [], cwd: root, env: { TEST_MCP_CONNECTION: "yes" } } })
    const id = added.servers[0].id
    expect(added.servers[0].connected).toBe(false)
    expect(record((await readMcpConfig(path)).mcpServers[id])).toMatchObject({ type: "stdio", command: entry.command,
      args: [], cwd: root, env: { TEST_MCP_CONNECTION: "yes" }, protocol_version: "2025-11-25", connected: false })
    expect(await manager.connect(id, true)).toMatchObject({ servers: [{ id, connected: true }] })
    expect(record(await manager.connect(id, false)).servers).toMatchObject([{ id, connected: false }])
    expect(errors).toEqual([])
    expect(catalog.length).toBeGreaterThan(1)
  } finally { await manager?.close(); hub.close(); await rm(directory, { recursive: true, force: true }) }
}, 30000)
