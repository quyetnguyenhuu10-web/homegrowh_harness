import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { resolve, join } from "node:path"
import { HubChannel } from "../../../lib/message_hub/ts/hub-channel.js"
import { createMcpManager } from "../../../lib/mcp-workspace/index.js"
import { startMcpPeer } from "../../../backend/src/runtime.public.js"
import { encodeWire, decodeWire } from "../src/protocol.public.js"
import { readMcpConfig } from "../../../lib/mcp-workspace/src/mcp_store.js"
import { object } from "../../desktop_protocol/src/protocol.public.js"
const startTestPeer = (input: Omit<Parameters<typeof startMcpPeer>[0], "connectHub" | "wire">) =>
  startMcpPeer({ ...input, connectHub: HubChannel.connect,
    wire: { encode: encodeWire, decode: decodeWire, object } })

const root = resolve(import.meta.dir, "../../..")
const executable = join(root, "executable/homegrowth_harness.exe")
const native = join(root, "Debug/mcp_client_runtime.exe")

async function fixture() {
  const requests: Record<string, unknown>[] = []
  const child = spawn(join(root, "executable/node/node.exe"),
    [join(root, "lib/mcp-workspace/tests/fixtures/mcp-http.mjs")],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  const exited = new Promise<void>((done, reject) => { child.once("error", reject); child.once("close", code => code === 0 ? done() : reject(new Error("HTTP fixture exited: " + code))) })
  const lines = createInterface({ input: child.stdout })
  const url = await new Promise<string>((done, reject) => {
    child.once("error", reject)
    lines.on("line", line => { const value: unknown = JSON.parse(line); if (!object(value)) return; if (typeof value.url === "string") done(value.url); else if (object(value.request)) requests.push(value.request) })
  })
  return { requests, url, async close() { child.stdin.end(); await exited; lines.close() },
    entry: { type: "http", url, protocol_version: "2025-11-25", timeout_ms: 2000 } }
}
async function rejected(promise: Promise<unknown>): Promise<unknown> { try { await promise } catch (cause) { return cause } throw new Error("Expected MCP failure") }
function records(value: unknown): Record<string, unknown>[] { if (!Array.isArray(value)) throw new Error("Expected array"); return value.map(record) }
function record(value: unknown): Record<string, unknown> {
  if (!object(value)) throw new Error("Expected an object")
  return value
}

test("native MCP Hub service paginates only selected servers and rejects disconnected or stale routes", async () => {
  const a = await fixture(), b = await fixture()
  const errors: unknown[] = []
  const endpoint = String.raw`\\.\pipe\hh.mcp.test.${randomUUID()}`
  const hub = await HubChannel.own(endpoint, executable)
  let peer: Awaited<ReturnType<typeof startMcpPeer>> | undefined
  try {
    peer = await startTestPeer({ endpoint, executable: native, arguments: [], hubExecutable: executable,
      onEvent: () => {}, onError: error => errors.push(error) })
    expect(await peer.request("list")).toEqual({ servers: [] })
    await peer.request("connect", { server_id: "a", entry: { ...a.entry, name: "HTTP MCP A" } })
    await peer.request("connect", { server_id: "b", entry: b.entry })
    const listed = record(await peer.request("list"))
    expect(records(listed.servers).map(item => item.id).sort((left, right) => String(left).localeCompare(String(right)))).toEqual(["a", "b"])
    const tools = record(await peer.request("tools", { server_id: "a" }))
    expect(tools.server_name).toBe("HTTP MCP A")
    expect(records(tools.tools).map(item => item.name)).toEqual(["echo", "second"])
    expect(a.requests.filter(item => item.method === "tools/list")).toHaveLength(2)
    expect(b.requests.filter(item => item.method === "tools/list")).toHaveLength(0)
    const result = record(await peer.request("call", { server_id: "a", generation: tools.generation, name: "echo", arguments: { text: "hello" } }))
    expect(JSON.stringify(result)).toContain("hello")
    expect(await rejected(peer.request("call", { server_id: "a", generation: tools.generation, name: "failure", arguments: {} })))
      .toMatchObject({ source: "mcp_server", message: "original fixture error", data: [{ response: { error: { code: -32602, data: { retained: 42 } } } }] })
    await peer.request("disconnect", { server_id: "a" })
    expect(await rejected(peer.request("tools", { server_id: "a" }))).toMatchObject({ type: "not_connected" })
    await peer.request("connect", { server_id: "a", entry: a.entry })
    expect(await rejected(peer.request("call", { server_id: "a", generation: tools.generation, name: "echo", arguments: {} })))
      .toMatchObject({ type: "stale_generation" })
    expect(errors).toEqual([])
  } finally { await peer?.close(); hub.close(); await a.close(); await b.close() }
}, 30000)

test("MCP manager persists additions disconnected and reports actual connection state independently", async () => {
  const remote = await fixture(), errors: unknown[] = []
  const directory = await mkdtemp(join(root, ".verify-audit/mcp-manager-"))
  const path = join(directory, "mcp.toml"), endpoint = String.raw`\\.\pipe\hh.mcp.test.${randomUUID()}`
  const hub = await HubChannel.own(endpoint, executable)
  let manager: Awaited<ReturnType<typeof createMcpManager>> | undefined
  try {
    manager = await createMcpManager({ path, endpoint, executable: native, arguments: [], hubExecutable: executable,
      onCatalog: () => {}, onError: error => errors.push(error) }, { startPeer: startTestPeer })
    const added = await manager.create({ name: "One", description: "fixture", authentication: "none", protocolVersion: "2025-11-25",
      connection: { kind: "server_url", url: remote.url } })
    const id = added.servers[0].id
    expect(added.servers[0].connected).toBe(false)
    expect((await readMcpConfig(path)).mcpServers[id].connected).toBe(false)
    expect(remote.requests).toHaveLength(0)
    expect((await manager.connect(id, true)).servers[0].connected).toBe(true)
    expect((await readMcpConfig(path)).mcpServers[id].connected).toBe(true)
    expect((await manager.connect(id, false)).servers[0].connected).toBe(false)
    expect((await readMcpConfig(path)).mcpServers[id].connected).toBe(false)
    expect(await rejected(manager.connect("unknown", true))).toMatchObject({ source: "desktop_mcp", operation: "connect" })
    expect(errors).toEqual([])
  } finally { await manager?.close(); hub.close(); await remote.close(); await rm(directory, { recursive: true, force: true }) }
}, 30000)
