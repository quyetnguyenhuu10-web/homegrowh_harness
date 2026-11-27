import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

type Json = Record<string, any>
type AccountAction = "start" | "login" | "select" | "clear-selection" | "disconnect" | "remove"
type VendorPage = {handle(req:IncomingMessage,res:ServerResponse,route:string,origin:string):boolean;close():Promise<void>}
const panels = new Map<string, { server: ReturnType<typeof createServer>; vendor:VendorPage|null }>()
// esbuild emits this entire backend bundle at dist/index.js.
const dist = fileURLToPath(new URL("./", import.meta.url))
const assets: Record<string, string> = {
  "panel.html": "text/html; charset=utf-8",
  "embedded.js": "application/javascript; charset=utf-8",
  "embedded.css": "text/css; charset=utf-8",
}
const err = (operation: string, message: string, causes: Json[] = []) => ({
  source: "antigravity", operation, type: causes.length ? "dependency_error" : "validation_error",
  message, data: [], causes,
})
const normalized = (cause: any, operation: string): Json =>
  cause?.source && typeof cause?.operation === "string" &&
  Array.isArray(cause.data) && Array.isArray(cause.causes)
    ? cause : err(operation, cause?.message || "Antigravity panel action failed")

function bodyOf(req: IncomingMessage, maximum = 4096): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let result = "", bytes = 0
    req.on("data", chunk => {
      bytes += chunk.length
      if (bytes > maximum) {
        reject(err("read_panel_request", "Panel request exceeds size limit"))
        req.destroy()
      } else result += chunk.toString("utf8")
    })
    req.on("end", () => resolveBody(result))
    req.on("error", reject)
  })
}

export async function openPanel(instanceId: string, rendererOrigin: string,
  deps: { status: () => Promise<Json>; action: (method: AccountAction, id?: string) => Promise<Json>;
    quota?: (id: string, force: boolean) => Promise<Json>;
    onError?: (error: Json) => void }) {
  if (!instanceId || panels.has(instanceId)) throw err("open", "Panel ID is invalid or already open")
  if (rendererOrigin !== "self" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin))
    throw err("open", "Invalid renderer origin")
  const standalone = rendererOrigin === "self"
  const moduleUrl = new URL("./vendor-projection.mjs",import.meta.url).href
  const vendor:VendorPage|null = standalone ? (await import(moduleUrl)).createVendorChatPage("antigravity",instanceId) : null
  const prefix = "/" + randomBytes(24).toString("hex") + "/"
  let closed = false
  const server = createServer((req, res) => {
    const route = new URL(req.url || "/", "http://127.0.0.1").pathname
    const path = route.startsWith(prefix) ? route.slice(prefix.length) : ""
    const reply = (code: number, value: Json) => {
      if (res.destroyed) return
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": rendererOrigin,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
      res.end(JSON.stringify(value))
    }
    const report = (cause: any, operation: string) => {
      const error = normalized(cause, operation)
      deps.onError?.(error)
      return error
    }
    if (vendor?.handle(req,res,path,rendererOrigin)) return
    if (path === "state" || path === "action" || path === "quota") {
      if (closed || (req.headers.origin !== rendererOrigin && !(standalone && req.method === "GET" && req.headers.origin === undefined && req.headers["sec-fetch-site"] === "same-origin")) ||
        req.headers.host !== "127.0.0.1:" + (server.address() as { port: number } | null)?.port) {
        res.writeHead(403); res.end(); return
      }
      const run = async () => {
        if (path === "state" && req.method === "GET") return deps.status()
        if (path === "quota" && req.method === "POST" &&
            req.headers["content-type"]?.startsWith("text/plain")) {
          const input = JSON.parse(await bodyOf(req))
          if (!input || typeof input.id !== "string" ||
              !/^[a-f0-9]{64}$/.test(input.id) ||
              (input.force !== undefined && typeof input.force !== "boolean"))
            throw err("quota", "Invalid quota account request")
          if (!deps.quota) throw err("quota", "Quota reader is unavailable")
          return deps.quota(input.id, input.force === true)
        }
        if (path === "action" && req.method === "POST" &&
            req.headers["content-type"]?.startsWith("text/plain")) {
          const input = JSON.parse(await bodyOf(req))
          if (!input || typeof input !== "object" ||
            !["start", "login", "select", "clear-selection", "disconnect", "remove"].includes(input.method))
            throw err("action", "Unknown Antigravity panel command")
          if (["select", "remove"].includes(input.method) &&
            (typeof input.id !== "string" || !/^[a-f0-9]{64}$/.test(input.id)))
            throw err("action", "Invalid account identity")
          return deps.action(input.method, input.id)
        }
        throw err("route", "Unsupported panel method")
      }
      void Promise.resolve().then(run)
        .then(value => reply(200, { value, error: null }),
          cause => reply(409, { value: null, error: report(cause, path) }))
      return
    }
    if (req.method !== "GET" || !Object.hasOwn(assets, path) ||
        new URL(req.url || "/", "http://127.0.0.1").search) {
      res.writeHead(404); res.end(); return
    }
    res.setHeader("Access-Control-Allow-Origin", rendererOrigin)
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Content-Type", assets[path])
    void readFile(resolve(dist, path)).then(bytes => res.end(bytes),
      cause => reply(404, { value: null, error: report(cause, "read_panel_asset") }))
  })
  await new Promise<void>((done, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", done)
  })
  if (rendererOrigin === "self") rendererOrigin = "http://127.0.0.1:" + (server.address() as {port:number}).port
  panels.set(instanceId, { server,vendor })
  return { ready: true, url: `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}panel.html` }
}

export async function closePanel(instanceId: string) {
  const panel = panels.get(instanceId)
  if (!panel) return { closed: true }
  panel.server.closeAllConnections()
  await Promise.all([new Promise<void>(done => panel.server.close(() => done())),panel.vendor?.close()])
  if(panels.get(instanceId)===panel)panels.delete(instanceId)
  return { closed: true }
}

export async function closeAllPanels() {
  await Promise.all([...panels.keys()].map(closePanel))
}
