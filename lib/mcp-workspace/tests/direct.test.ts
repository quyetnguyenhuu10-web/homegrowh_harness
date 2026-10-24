import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpManager, type McpCreate, type McpManager } from "../index.js"
import { fakePeer, originalError } from "./fake-peer.js"

const server: McpCreate = { name: "Fixture", description: "retained", authentication: "none",
  protocolVersion: "2025-11-25", connection: { kind: "server_url", url: "http://127.0.0.1:1/mcp" } }
async function fixture(callback?: () => void) {
  const directory = await mkdtemp(join(tmpdir(), "hh-mcp-direct-")), path = join(directory, "mcp.toml")
  const peer = fakePeer(), errors: unknown[] = [], catalogs: unknown[] = []
  const options = { path, endpoint: "fixture", executable: "fixture.exe",
    sandbox: { workspace: directory, read_execute_roots: [directory], network: "none" as const, deny_write_paths: [path] },
    onCatalog(servers: unknown, revision: number) { callback?.(); catalogs.push({ servers, revision }) },
    onError(error: unknown) { errors.push(error) },
  }
  let manager: McpManager | undefined
  return { directory, path, peer, errors, catalogs, options,
    async open() { manager = await createMcpManager(options, peer.dependencies); return manager },
    async dispose() { try { if (manager) await manager.close() } finally { await rm(directory, { recursive: true, force: true }) } },
  }
}

test("public local facade owns config/catalog and preserves the explicit sandbox without Plugin Service", async () => {
  const f = await fixture()
  try {
    const manager = await f.open()
    expect(f.peer.options?.sandbox).toBe(f.options.sandbox)
    const added = await manager.create(server), id = added.servers[0].id
    expect(added.servers[0]).toMatchObject({ name: "Fixture", connected: false })
    expect(f.peer.requests).toEqual([])
    expect(await readFile(f.path, "utf8")).toContain("connected = false")
    const connected = await manager.connect(id, true)
    expect(connected.servers[0].connected).toBe(true)
    expect(connected.revision).toBeGreaterThan(added.revision)
    expect(await readFile(f.path, "utf8")).toContain("connected = true")
    expect((await manager.connect(id, false)).servers[0].connected).toBe(false)
    expect(f.peer.requests.map(request => request.method)).toEqual(["connect", "disconnect"])
  } finally { await f.dispose() }
})

test("stale generation disconnect cannot clear a newer connection; error causes are forwarded intact", async () => {
  const f = await fixture()
  try {
    const manager = await f.open(), id = (await manager.create(server)).servers[0].id
    f.peer.event({ type: "state", server: { id, connected: true, generation: "g2" } })
    f.peer.event({ type: "state", server: { id, connected: false, generation: "g1" } })
    expect((await manager.list()).servers[0].connected).toBe(true)
    f.peer.event({ type: "error", error: originalError })
    expect(f.errors[0]).toBe(originalError)
    f.peer.event({ type: "state", server: { id, connected: false, generation: "g2" } })
    expect((await manager.list()).servers[0].connected).toBe(false)
  } finally { await f.dispose() }
})

test("restore attempts only saved connected choices once and never retries a failed connection", async () => {
  const f = await fixture()
  try {
    await writeFile(f.path, 'note = "keep"\n[mcpServers.saved]\nname = "Saved"\nconnected = true\n[mcpServers.idle]\nconnected = false\n')
    const manager = await f.open()
    f.peer.failNext(originalError)
    await manager.restore(); await manager.restore()
    expect(f.peer.requests.map(request => request.input.server_id)).toEqual(["saved"])
    expect(f.errors).toEqual([originalError])
    expect((await manager.list()).servers.every(item => !item.connected)).toBe(true)
    expect(await readFile(f.path, "utf8")).toContain('note = "keep"')
  } finally { await f.dispose() }
})

test("direct callers get manifest validation before disk mutation or native connection", async () => {
  const f = await fixture()
  try {
    const manager = await f.open()
    await expect(manager.create({ ...server, name: " " })).rejects.toMatchObject({ type: "validation_error" })
    await expect(readFile(f.path)).rejects.toMatchObject({ code: "ENOENT" })
    const id = (await manager.create(server)).servers[0].id
    await expect(manager.connect(id, "yes" as unknown as boolean)).rejects.toMatchObject({ type: "validation_error" })
    expect(f.peer.requests).toEqual([])
  } finally { await f.dispose() }
})

test("Tunnel ID configuration survives the full create/connection persistence path", async () => {
  const f = await fixture()
  try {
    const manager = await f.open()
    const tunnel: McpCreate = { ...server, name: "Hosted tunnel",
      connection: { kind: "tunnel",
        tunnelId: "custom-12345",
        endpointUrlTemplate: "https://mcp.example.test/connector/{tunnel_id}" } }
    const created = await manager.create(tunnel)
    const id = created.servers[0].id
    const stored = await readFile(f.path, "utf8")
    expect(stored).toContain('tunnel_id = "custom-12345"')
    expect(stored).toContain('tunnel_url_template = "https://mcp.example.test/connector/{tunnel_id}"')
    expect(stored).toContain('connection_kind = "tunnel"')
    expect(stored).not.toContain("\nurl = ")
    expect(f.peer.requests).toEqual([])
    await manager.connect(id, true)
    expect(f.peer.requests[0]).toMatchObject({ method: "connect",
      input: { server_id: id, entry: { type: "http", connection_kind: "tunnel",
        tunnel_id: tunnel.connection.kind === "tunnel" ? tunnel.connection.tunnelId : "",
        tunnel_url_template: "https://mcp.example.test/connector/{tunnel_id}" } } })
  } finally { await f.dispose() }
})

test("failed native requests keep their original error without poisoning subsequent operations", async () => {
  const f = await fixture()
  try {
    const manager = await f.open(), id = (await manager.create(server)).servers[0].id
    f.peer.failNext(originalError)
    await expect(manager.connect(id, true)).rejects.toBe(originalError)
    expect((await manager.list()).servers[0].connected).toBe(false)
    expect((await manager.connect(id, true)).servers[0].connected).toBe(true)
  } finally { await f.dispose() }
})

test("close drains owned work, blocks new requests and ignores late callbacks", async () => {
  const f = await fixture()
  let release!: () => void
  try {
    const manager = await f.open(), id = (await manager.create(server)).servers[0].id
    const gate = new Promise<void>(done => { release = done })
    f.peer.onRequest(async () => { await gate })
    const connecting = manager.connect(id, true)
    const closing = manager.close()
    await expect(manager.list()).rejects.toMatchObject({ operation: "request" })
    expect(f.peer.closeCalls).toBe(0)
    release(); await connecting; await closing
    expect(f.peer.closeCalls).toBe(1)
    const count = f.catalogs.length
    f.peer.event({ type: "closed" })
    expect(f.catalogs).toHaveLength(count)
  } finally { release?.(); await f.dispose() }
})

test("startup observer failure closes its new peer and preserves both failures if cleanup also fails", async () => {
  const f = await fixture(() => { throw originalError })
  const cleanup = { ...originalError, operation: "close", message: "cleanup failed" }
  try {
    f.peer.failClose(cleanup)
    await expect(f.open()).rejects.toMatchObject({ causes: [originalError, cleanup] })
    expect(f.peer.closeCalls).toBe(1)
  } finally { await f.dispose() }
})

test("config commit failure rolls back a newly connected peer without hiding the storage error", async () => {
  const f = await fixture()
  try {
    const manager = await f.open(), id = (await manager.create(server)).servers[0].id
    f.peer.onRequest(async method => {
      if (method === "connect") { await rm(f.path); await mkdir(f.path) }
    })
    await expect(manager.connect(id, true)).rejects.toMatchObject({ source: "desktop_mcp", operation: "write_config" })
    expect(f.peer.requests.map(request => request.method)).toEqual(["connect", "disconnect"])
  } finally { await f.dispose() }
})
