import { afterEach, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import { extensionControl } from "../../../backend/src/backend/extension_control.js"
import { normalize_error } from "@hh/error-contract"
import { error, object } from "@hh/desktop-protocol"

const hostPort = { error, object, normalizeError: normalize_error }

const originalUrl = process.env.HH_DESKTOP_EXTENSION_CONTROL_URL
const originalSecret = process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET
let server: Server | undefined
afterEach(async () => {
  if (originalUrl === undefined) delete process.env.HH_DESKTOP_EXTENSION_CONTROL_URL
  else process.env.HH_DESKTOP_EXTENSION_CONTROL_URL = originalUrl
  if (originalSecret === undefined) delete process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET
  else process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET = originalSecret
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
  server = undefined
})

test("Extension Host buffer strips backend-only owner fields from list/deploy and keeps open identity", async () => {
  const requests: Record<string, unknown>[] = []
  const key = "0".repeat(64)
  server = createServer((request, response) => {
    let body = ""
    request.on("data", chunk => { body += String(chunk) })
    request.on("end", () => {
      expect(request.headers.authorization).toBe(`Bearer ${key}`)
      expect(request.url).toBe("/extension-control")
      const parsed: Record<string, unknown> = JSON.parse(body)
      requests.push(parsed)
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ value: { ok: true }, error: null }))
    })
  })
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  if (!address || typeof address === "string") throw Error("Missing bound address")
  process.env.HH_DESKTOP_EXTENSION_CONTROL_URL = `http://127.0.0.1:${address.port}/extension-control`
  process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET = key
  const signal = new AbortController().signal
  await extensionControl({ method: "list", conversationId: "owner-A" }, signal, hostPort)
  await extensionControl({ method: "deploy", conversationId: "owner-A",
    extensionId: "example", install: false }, signal, hostPort)
  await extensionControl({ method: "open", conversationId: "owner-A",
    extensionId: "example" }, signal, hostPort)
  expect(requests).toEqual([
    { method: "list" },
    { method: "deploy", extensionId: "example", install: false },
    { method: "open", conversationId: "owner-A", extensionId: "example" },
  ])
})

test("Host control rejects missing trusted capability before network I/O", async () => {
  delete process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET
  await expect(extensionControl({ method: "list", conversationId: "owner-A" },
    new AbortController().signal, hostPort)).rejects.toThrow("unavailable")
})
