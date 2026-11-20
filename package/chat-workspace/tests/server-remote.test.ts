import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { normalize_error } from "@hh/error-contract"
import { isRequest } from "@hh/desktop-protocol"
import { createWorkspaceServerOwner } from "../../../backend/src/server.shared_leaf.js"

test("opt-in remote uses one listener, independent bearer and a restricted same-origin API", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-remote-test-"))
  const desktop = join(root, "desktop"), mobile = join(root, "mobile")
  await mkdir(join(mobile, "assets"), { recursive: true })
  await mkdir(desktop, { recursive: true })
  await writeFile(join(desktop, "index.html"), "desktop-only")
  await writeFile(join(mobile, "index.html"), "remote-mobile")
  await writeFile(join(mobile, "assets", "main.js"), "console.log('mobile')")
  let listener!: (request: unknown, response: unknown) => Promise<void>
  let bind = "", bindPort = -1
  const fakeServer = {
    listening: true,
    once() {},
    listen(port: number, hostname: string, done: () => void) { bind = hostname; bindPort = port; done() },
    address: () => ({ port: 9099 }),
    closeAllConnections() {},
    close(done: () => void) { fakeServer.listening = false; done() },
  }
  const open = createWorkspaceServerOwner({
    // @ts-expect-error: HTTP test double deliberately captures the listener.
    createServer: (handler: typeof listener) => { listener = handler; return fakeServer },
    normalize_error, isRequest,
    // @ts-expect-error: test supplies only network properties used by the owner.
    networkInterfaces: () => ({ eth0: [{
      address: "192.168.4.10", netmask: "255.255.255.0", family: "IPv4",
      internal: false, cidr: "192.168.4.10/24", mac: "00:00:00:00:00:01",
    }] }),
  }).openChatWorkspaceServer
  const calls: string[] = []
  const request = async (path: string, options: {
    host?: string; origin?: string; peer?: string; local?: string;
    method?: string; body?: unknown; fetchSite?: string;
  } = {}) => {
    const bytes = options.body === undefined ? "" : JSON.stringify(options.body)
    const req = Object.assign(Readable.from([Buffer.from(bytes)]), {
      url: path, method: options.method ?? "GET",
      socket: { remoteAddress: options.peer ?? "192.168.4.20",
        localAddress: options.local ?? "192.168.4.10" },
      headers: {
        host: options.host ?? "192.168.4.10:9099",
        origin: options.origin,
        "sec-fetch-site": options.fetchSite,
      },
    })
    const response = {
      status: 0, body: "", headersSent: false, headers: {} as Record<string, string>,
      setHeader(name: string, value: string) { response.headers[name] = value },
      writeHead(status: number, headers?: Record<string, string>) {
        response.status = status; response.headersSent = true
        Object.assign(response.headers, headers); return response
      },
      end(value?: string | Buffer) { response.body += value?.toString() ?? ""; return response },
      write(value: string) { response.body += value; return true },
    }
    await listener(req, response)
    return response
  }
  try {
    const server = await open(desktop, async input => {
      calls.push(input.method)
      return { accepted: input.method }
    }, undefined, { list: async () => [{ name: "readme.md" }] }, undefined,
    { lanIp: "192.168.4.10", mobileAssets: mobile, port: "28997" })
    try {
      expect(bind).toBe("0.0.0.0")
      expect(bindPort).toBe(28997)
      expect(server.url).toStartWith("http://127.0.0.1:9099/")
      expect(server.remoteUrl).toStartWith("http://192.168.4.10:9099/")
      const localBase = new URL(server.url).pathname.replace(/index\.html$/, "")
      const remoteBase = new URL(server.remoteUrl!).pathname.replace(/mobile\/index\.html$/, "")
      expect(remoteBase).not.toBe(localBase)
      expect(remoteBase).toMatch(/^\/[0-9a-f]{48}\/$/)
      expect((await request(remoteBase + "mobile/index.html")).body).toBe("remote-mobile")
      expect((await request(remoteBase + "mobile/assets/main.js")).status).toBe(200)
      const stream = await request(remoteBase + "events")
      expect(stream.status).toBe(200)
      server.emit({ type: "status", conversationId: "conv", text: "remote-event" })
      expect(stream.body).toContain("remote-event")
      const directory = await request(remoteBase + "directory?conversationId=conv&path=D%3A%5Crepo")
      expect(directory.status).toBe(200)
      expect(JSON.parse(directory.body).value[0].name).toBe("readme.md")
      expect((await request(remoteBase + "index.html")).status).toBe(404)
      expect((await request(remoteBase + "mobile/../../../desktop/index.html")).status).toBe(404)
      expect((await request(localBase + "index.html", {
        host: "127.0.0.1:9099", peer: "127.0.0.1", local: "127.0.0.1",
      })).body).toBe("desktop-only")
      expect((await request(localBase + "index.html")).status).toBe(404)
      expect((await request(remoteBase + "mobile/index.html", { host: "attacker:9099" })).status).toBe(404)
      expect((await request(remoteBase + "mobile/index.html", { peer: "192.168.5.20" })).status).toBe(404)
      expect((await request(remoteBase + "mobile/index.html", { peer: "1.2.3.4" })).status).toBe(404)
      expect((await request(remoteBase + "mobile/index.html", { origin: "http://evil.example" })).status).toBe(403)
      expect((await request(remoteBase + "mobile/index.html", { fetchSite: "cross-site" })).status).toBe(403)

      const api = (body: unknown, origin = "http://192.168.4.10:9099") =>
        request(remoteBase + "api", { method: "POST", body, origin })
      expect((await api({ request: { method: "bootstrap" } })).status).toBe(200)
      expect((await api({ request: {
        method: "open", conversationId: "conv", viewId: "phone",
      } })).status).toBe(403)
      expect((await api({ request: {
        method: "open", conversationId: "conv", viewId: "remote-mobile:1", secondary: true,
      } })).status).toBe(200)
      const page = (viewId: string) => api({ request: { method: "page",
        conversationId: "conv", viewId, page: { type: "page", direction: "older", requestId: 1 } } })
      expect((await page("desktop-primary-id")).status).toBe(403)
      expect((await page("remote-mobile:1")).status).toBe(200)
      expect((await api({ request: { method: "release_view",
        conversationId: "conv", viewId: "remote-mobile:1" } })).status).toBe(200)
      expect((await page("remote-mobile:1")).status).toBe(403)
      expect((await api({ request: {
        method: "set_host_loopback", conversationId: "conv", enabled: true,
      } })).status).toBe(200)
      expect((await api({ request: {
        method: "set_filesystem_mode", conversationId: "conv", mode: "workspace_rw_ask",
      } })).status).toBe(200)
      expect((await api({ request: {
        method: "mcp_connect", mcpId: "other", connected: true,
      } })).status).toBe(403)
      expect((await api({ request: { method: "shutdown" } })).status).toBe(500)
      expect((await api({ request: { method: "create", repositoryPath: "D:\\repo" } }, "http://evil.example")).status).toBe(403)
      expect((await request(remoteBase + "api", { method: "POST",
        body: { request: { method: "send", input: {} } },
      })).status).toBe(403)
      expect(calls).toEqual(["bootstrap", "open", "page", "release_view",
        "set_host_loopback", "set_filesystem_mode"])
    } finally { await server.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("remote listener cannot start on a public, unassigned or unsafe LAN address", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-remote-invalid-"))
  try {
    const open = createWorkspaceServerOwner({
      // @ts-expect-error: never invoked for invalid remote configurations.
      createServer: () => { throw new Error("server must not bind") },
      normalize_error, isRequest,
      networkInterfaces: () => ({}),
    }).openChatWorkspaceServer
    for (const ip of ["8.8.8.8", "0.0.0.0", "127.0.0.1", "192.168.1.12", "::1", "192.168.1.01"]) {
      await expect(open(root, async () => ({}), undefined, undefined, undefined,
        { lanIp: ip, mobileAssets: root })).rejects.toThrow()
    }
    for (const port of ["80", "65536", "0", "1e5", "-1", "28997.5"]) {
      await expect(open(root, async () => ({}), undefined, undefined, undefined,
        { lanIp: "192.168.1.12", mobileAssets: root, port })).rejects.toThrow("Remote LAN port")
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
