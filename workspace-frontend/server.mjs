import http from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { createReadStream } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { resolve, relative, isAbsolute, extname, sep } from "node:path"
import { pipeline } from "node:stream/promises"
import { pathToFileURL } from "node:url"
import { createSurfaceProcesses, validConversationId } from "./surface-process.mjs"

const hex = /^[a-f0-9]{64}$/
const mime = new Map(Object.entries({
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".ico": "image/x-icon", ".woff": "font/woff",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".wasm": "application/wasm",
}))
function equals(a, b) {
  return typeof a === "string" && a.length === b.length
    && Buffer.byteLength(a) === Buffer.byteLength(b)
    && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}
function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  res.end(JSON.stringify(value))
}
function fail(res, status, operation, message, cause) {
  const encodeCause = item => ({ source: "node", operation, type: "system_error",
    message: String(item.message), data: [{ code: item.code ?? null }],
    causes: item instanceof AggregateError ? item.errors.map(encodeCause) : [] })
  const causes = cause ? [encodeCause(cause)] : []
  json(res, status, { value: null, error: { source: "workspace_frontend", operation,
    type: "http_error", message, data: [{ status }], causes } })
}
async function body(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) return null
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024) return null
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return null }
}
function exactObject(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function proxyAllowed(path, method) {
  if (path === "/api") return method === "POST"
  if (path === "/events" || path === "/fonts") return method === "GET"
  if (path === "/directory") return method === "GET" || method === "HEAD"
  if (path === "/font-upload" || path === "/font-assign") return method === "POST"
  if (/^\/font\/[a-f0-9]{64}$/.test(path)) return ["GET", "DELETE"].includes(method)
  if (/^\/image-upload\/[a-zA-Z0-9_-]{1,160}$/.test(path)) return method === "POST"
  if (/^\/image\/[a-zA-Z0-9_-]{1,160}\/[a-f0-9]{64}$/.test(path)) return method === "GET"
  return false
}
function proxy(req, res, target) {
  const headers = { host: target.host }
  // Only renderer protocol headers cross the boundary; no Host bearer/cookie.
  for (const key of ["accept", "content-type", "content-length", "last-event-id", "range", "if-none-match"]) {
    if (req.headers[key] !== undefined) headers[key] = req.headers[key]
  }
  if (req.headers.origin !== undefined) headers.origin = target.origin
  const upstream = http.request(target, { method: req.method, headers }, reply => {
    upstream.setTimeout(0)
    if (reply.statusCode >= 300 && reply.statusCode < 400 && reply.statusCode !== 304) {
      reply.destroy()
      return fail(res, 502, "proxy", "Unexpected upstream redirect")
    }
    const outgoing = {}
    for (const key of ["content-type", "content-length", "content-encoding", "cache-control", "etag", "last-modified", "content-range", "accept-ranges", "content-disposition", "x-content-type-options"]) {
      if (reply.headers[key] !== undefined) outgoing[key] = reply.headers[key]
    }
    res.writeHead(reply.statusCode, outgoing)
    res.flushHeaders()
    void pipeline(reply, res).catch(() => res.destroy())
  })
  upstream.setTimeout(30000, () => upstream.destroy(new Error("Upstream response deadline")))
  upstream.on("error", cause => {
    if (!res.headersSent && !res.destroyed) fail(res, 502, "proxy", "Workspace request failed", cause)
    else res.destroy()
  })
  res.once("close", () => upstream.destroy())
  req.once("aborted", () => upstream.destroy())
  req.pipe(upstream)
}

export async function startWorkspaceFrontend({ workspaceUrl, assets, port = 0, controlToken, ackTimeoutMs = 5000,
  conversationId, surfaceId, vendorGrants = {} }) {
  const backend = new URL(workspaceUrl)
  if (backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" || !backend.port
    || backend.username || backend.password || backend.search || backend.hash
    || !["/", "/chat/", "/chat/index.html", "/chat"].includes(backend.pathname))
    throw new Error("Workspace URL must be the exact loopback renderer origin or /chat/ document")
  if (!hex.test(controlToken ?? "")) throw new Error("Control token must be 64 lowercase hex characters")
  const childMode = conversationId !== undefined || surfaceId !== undefined
  const grants=Object.entries(vendorGrants)
  if (grants.some(([id,token])=>!["codex-gateway","antigravity"].includes(id)||!hex.test(token)||token===controlToken)
      || new Set(grants.map(([,token])=>token)).size!==grants.length || (childMode&&grants.length))
    throw new Error("Invalid vendor surface grants")
  if (childMode && (!validConversationId(conversationId) || !hex.test(surfaceId ?? "") || port !== 0))
    throw new Error("Invalid child surface identity")
  const root = await realpath(assets)
  if (!(await stat(root)).isDirectory() || !(await stat(resolve(root, "index.html"))).isFile())
    throw new Error("Assets directory must contain index.html")
  const cap = randomBytes(32).toString("hex")
  // Cookies are scoped by name as loopback origins on different ports share cookies.
  const cookieName = "hh_frontend_" + randomBytes(8).toString("hex")
  const cookieValue = randomBytes(32).toString("hex")
  const surfaces = childMode ? null : createSurfaceProcesses({ workspaceUrl, assets: root })
  let origin
  let renderer = null
  let pending = null
  let revision = 0
  let visible = true
  let connectedOnce = false
  let confirmed = false
  let headerRevision = 0
  let header = null
  const headerStreams = new Set()
  function sendHeaderRevision(stream) {
    if (stream.destroyed || !stream.write("data: " + JSON.stringify({ revision: headerRevision }) + "\n\n")) {
      headerStreams.delete(stream)
      stream.destroy()
    }
  }
  async function readTitle(res) {
    const current = header
    const currentRevision = headerRevision
    if (!current) return fail(res, 503, "title", "Renderer header is not ready")
    let title = current.title
    if (current.view === "home" && current.conversationId !== null) {
      const abort = new AbortController()
      const cancel = () => abort.abort()
      res.once("close", cancel)
      let response, result
      try {
        response = await fetch(new URL("/chat/api", backend.origin), {
          method: "POST", redirect: "error",
          headers: { "Content-Type": "application/json", Origin: backend.origin },
          body: JSON.stringify({ request: { method: "bootstrap" } }),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
        })
        result = await response.json()
      } catch (cause) {
        if (res.destroyed) return
        if (currentRevision !== headerRevision) return fail(res, 409, "title", "Header revision changed")
        return fail(res, 502, "title", "Workspace title request failed", cause)
      } finally {
        res.off("close", cancel)
      }
      if (res.destroyed) return
      if (currentRevision !== headerRevision) return fail(res, 409, "title", "Header revision changed")
      if (result?.error && exactObject(result.error, ["source", "operation", "type", "message", "data", "causes"]))
        return json(res, 502, { value: null, error: result.error })
      if (!response.ok || result?.error !== null || !Array.isArray(result?.value?.conversations))
        return fail(res, 502, "title", "Workspace returned an invalid conversation catalog")
      const matches = result.value.conversations.filter(row => row?.id === current.conversationId)
      if (matches.length !== 1 || typeof matches[0].title !== "string")
        return fail(res, 502, "title", "Displayed conversation title is missing or ambiguous")
      title = matches[0].title
    }
    return json(res, 200, { revision: currentRevision, ...current, title })
  }
  function settle(status, message) {
    if (!pending) return
    const current = pending
    pending = null
    clearTimeout(current.timer)
    if (current.res.destroyed) return
    if (status === 200) json(current.res, 200, { revision, visible })
    else fail(current.res, status, "navigation", message)
  }
  function disconnect(stream) {
    if (renderer !== stream) return
    renderer = null
    confirmed = false
    settle(503, "Renderer disconnected before acknowledgement")
    stream.destroy()
  }
  function emit(nextVisible) {
    if (!renderer || renderer.destroyed) return false
    if (!renderer.write("data: " + JSON.stringify({ revision, visible: nextVisible }) + "\n\n")) {
      disconnect(renderer)
      return false
    }
    return true
  }
  async function route(req, res) {
    const method = req.method
    const raw = req.url ?? ""
    if (req.headers.host !== new URL(origin).host || (req.headers.origin !== undefined && req.headers.origin !== origin))
      return fail(res, 403, "authorize", "Request origin is not authorized")
    // Reject ambiguous path syntax before URL normalization (including Windows separators).
    const rawPath = raw.split("?")[0]
    if (!raw.startsWith("/") || raw.startsWith("//") || /[%\\\\]/.test(rawPath)
      || rawPath.split("/").some(part => part === "." || part === ".."))
      return fail(res, 400, "route", "Invalid request path")
    const url = new URL(raw, origin)
    if (url.origin !== origin) return fail(res, 403, "route", "Invalid request origin")
    const path = url.pathname
    const hasCap = url.searchParams.getAll("cap").length === 1 && equals(url.searchParams.get("cap"), cap)
    const splitDocument = path === "/navigation.html" || path === "/chat-container.html"
    if (splitDocument && childMode) return fail(res, 404, "assets", "Unknown surface document")
    const document = splitDocument || path === "/" || path === "/index.html"
    const splitIdentity = hasCap && [...url.searchParams].length === 3
      && url.searchParams.get("hh_workspace_frontend") === "1" && url.searchParams.get("embedded") === "1"
    if (splitDocument && !splitIdentity)
      return fail(res, 403, "assets", "Workspace document identity required")
    // A top-level WebView may be initiated by a different origin. Only the
    // capability-bearing entry document can cross that navigation boundary.
    if (["cross-site", "same-site"].includes(req.headers["sec-fetch-site"])
      && !(document && method === "GET" && hasCap && req.headers["sec-fetch-mode"] === "navigate"))
      return fail(res, 403, "authorize", "Request origin is not authorized")
    const browser = (req.headers.cookie ?? "").split(";").some(item => equals(item.trim(), cookieName + "=" + cookieValue))
    const host = equals(req.headers.authorization, "Bearer " + controlToken) && req.headers.origin === undefined
    if (path === "/v1/surfaces" || path.startsWith("/v1/surfaces/")) {
      if (!surfaces) return fail(res, 404, "surface", "Surface allocation unavailable")
      const vendor=req.headers.origin===undefined && req.headers["sec-fetch-site"]===undefined
        ? grants.find(([,token])=>equals(req.headers.authorization,"Bearer "+token))?.[0] : undefined
      if (!host && !vendor) return fail(res, 403, "surface", "Surface owner capability required")
      const pageId=vendor?req.headers["x-hh-extension-page"]:null
      if(vendor&&(typeof pageId!=="string"||!/^[a-zA-Z0-9_-]{1,160}$/.test(pageId)))
        return fail(res,400,"surface","Exact vendor page identity required")
      if (url.search) return fail(res, 400, "surface", "Unexpected query")
      if (path === "/v1/surfaces") {
        if (method !== "POST") return fail(res, 405, "surface", "Unsupported method")
        const value = await body(req)
        if (!exactObject(value, ["conversationId"]) || !validConversationId(value.conversationId))
          return fail(res, 400, "surface", "Expected exact conversationId")
        const abort = new AbortController()
        let descriptor
        const cancel = () => {
          if (res.writableFinished) return
          abort.abort()
          if (descriptor) void surfaces.remove(descriptor.surfaceId).catch(() => {
            // Owner retains the process until its close event; shutdown joins it.
          })
        }
        res.once("close", cancel)
        if (res.destroyed) abort.abort()
        try {
          descriptor = await surfaces.open(value.conversationId, abort.signal, vendor??"desktop",pageId)
          if (abort.signal.aborted || res.destroyed) {
            await surfaces.remove(descriptor.surfaceId)
            return
          }
          json(res, 201, descriptor)
        } finally {
          if (!descriptor || res.writableFinished) res.off("close", cancel)
        }
        return
      }
      const id = path.slice("/v1/surfaces/".length)
      if (!hex.test(id)) return fail(res, 404, "surface", "Unknown surface")
      if (method === "GET") {
        if (!host) return fail(res,403,"surface","Host capability required")
        const descriptor=surfaces.describe(id)
        return descriptor?json(res,200,descriptor):fail(res,404,"surface","Unknown surface")
      }
      if (method !== "DELETE") return fail(res, 405, "surface", "Unsupported method")
      if (!(await surfaces.remove(id,vendor??"desktop",pageId))) return fail(res, 404, "surface", "Unknown surface")
      res.writeHead(204, { "Cache-Control": "no-store" })
      return res.end()
    }
    if (path.startsWith("/workspace-control/")) {
      if (childMode) return fail(res, 404, "control", "Navigation control unavailable")
      if (path === "/workspace-control/title" || path === "/workspace-control/header-events") {
        if (!host) return fail(res, 403, "header", "Host capability required")
        if (url.search || method !== "GET") return fail(res, 400, "header", "Expected exact GET")
        if (path === "/workspace-control/title") return readTitle(res)
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" })
        res.flushHeaders()
        headerStreams.add(res)
        res.once("close", () => headerStreams.delete(res))
        sendHeaderRevision(res)
        return
      }
      if (path === "/workspace-control/navigation") {
        if (!host) return fail(res, 403, "navigation", "Host capability required")
        if (!renderer || !confirmed) return fail(res, 503, "navigation", "Renderer is not ready")
        if (pending) return fail(res, 409, "navigation", "Navigation request already pending")
        if (method === "GET") return json(res, 200, { revision, visible })
        if (method !== "POST") return fail(res, 405, "navigation", "Unsupported method")
        const value = await body(req)
        if (!exactObject(value, ["visible"]) || typeof value.visible !== "boolean")
          return fail(res, 400, "navigation", "Expected a boolean visible")
        if (!renderer || !confirmed) return fail(res, 503, "navigation", "Renderer is not ready")
        if (pending) return fail(res, 409, "navigation", "Navigation request already pending")
        revision++
        const timer = setTimeout(() => {
          settle(504, "Renderer acknowledgement deadline exceeded")
          if (renderer) disconnect(renderer)
        }, ackTimeoutMs)
        pending = { res, timer, visible: value.visible }
        res.once("close", () => {
          if (pending?.res === res) {
            settle(503, "Host request cancelled")
            if (renderer) disconnect(renderer)
          }
        })
        if (!emit(value.visible) && pending) settle(503, "Renderer is not reachable")
        return
      }
      if (!hasCap || !browser) return fail(res, 403, "authorize", "Renderer capability required")
      if (path === "/workspace-control/header" && method === "POST") {
        if (req.headers.origin !== origin) return fail(res, 403, "header", "Exact renderer origin required")
        if ([...url.searchParams].length !== 1) return fail(res, 400, "header", "Unexpected query")
        const value = await body(req)
        if (!exactObject(value, ["conversationId", "title", "navigationWidth", "view"])
          || !(value.conversationId === null || validConversationId(value.conversationId))
          || typeof value.title !== "string" || value.title.length > 256 || value.title.includes("\x00")
          || typeof value.navigationWidth !== "number" || !Number.isFinite(value.navigationWidth)
          || value.navigationWidth < 0 || value.navigationWidth > 32767
          || !["home", "mcp", "personalization"].includes(value.view))
          return fail(res, 400, "header", "Invalid renderer header presentation")
        if (!header || ["conversationId", "title", "navigationWidth", "view"].some(key => header[key] !== value[key])) {
          header = value
          headerRevision++
          for (const stream of headerStreams) sendHeaderRevision(stream)
        }
        return json(res, 200, { revision: headerRevision })
      }
      if (path === "/workspace-control/events" && method === "GET") {
        if (renderer) return fail(res, 409, "events", "Renderer already subscribed")
        renderer = res
        confirmed = false
        if (connectedOnce) revision++
        connectedOnce = true
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" })
        res.flushHeaders()
        res.once("close", () => disconnect(res))
        emit(visible)
        return
      }
      if (path === "/workspace-control/navigation/ack" && method === "POST") {
        if (req.headers.origin !== origin) return fail(res, 403, "ack", "Exact renderer origin required")
        const stream = renderer
        const value = await body(req)
        if (!exactObject(value, ["revision", "visible"]) || !Number.isSafeInteger(value.revision)
          || typeof value.visible !== "boolean")
          return fail(res, 400, "ack", "Invalid acknowledgement")
        if (!stream || renderer !== stream || value.revision !== revision
          || value.visible !== (pending?.visible ?? visible) || (confirmed && !pending))
          return fail(res, 409, "ack", "Acknowledgement does not match outstanding revision")
        visible = value.visible
        confirmed = true
        settle(200)
        return json(res, 200, { revision, visible })
      }
      return fail(res, 404, "control", "Unknown control route")
    }
    // A spawned Chat document can be mounted by an independent extension.
    // Its own server, not an Electron preload or caller-supplied query,
    // supplies the conversation identity after the URL capability bootstrap.
    if (path === "/surface-context") {
      if (!childMode || method !== "GET") return fail(res, 404, "surface", "Unknown surface context")
      if (!browser || !hasCap || [...url.searchParams].length !== 1)
        return fail(res, 403, "surface", "Surface document capability required")
      return json(res, 200, { surfaceId, slotId: surfaceId, conversationId, kind: "vendor" })
    }
    if (proxyAllowed(path, method)) {
      if (!browser) return fail(res, 403, "proxy", "Renderer session required")
      if (!["GET", "HEAD"].includes(method) && req.headers.origin !== origin)
        return fail(res, 403, "proxy", "Exact renderer origin required")
      return proxy(req, res, new URL("/chat" + path + url.search, backend.origin))
    }
    if (method !== "GET" && method !== "HEAD") return fail(res, 404, "route", "Unknown route")
    if (childMode && document && (url.searchParams.getAll("hh_chat_surface").length !== 1
      || url.searchParams.get("hh_chat_surface") !== surfaceId || !hasCap
      || [...url.searchParams].length !== 2))
      return fail(res, 403, "assets", "Surface document identity required")
    if (document && hasCap && method === "GET") {
      res.setHeader("Set-Cookie", cookieName + "=" + cookieValue + "; Path=/; HttpOnly; SameSite=Strict")
    } else if (!browser) return fail(res, 403, "assets", "Renderer session required")
    const name = document ? "index.html" : path.slice(1)
    const type = mime.get(extname(name).toLowerCase())
    if (!type || !/^[a-zA-Z0-9_./-]+$/.test(name)) return fail(res, 404, "assets", "Unknown asset")
    let file, info
    try {
      file = await realpath(resolve(root, name))
      const rel = relative(root, file)
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return fail(res, 403, "assets", "Asset outside root")
      info = await stat(file)
    } catch (cause) {
      return fail(res, 404, "assets", "Asset not found", cause)
    }
    if (!info.isFile()) return fail(res, 404, "assets", "Asset not found")
    res.writeHead(200, { "Content-Type": type, "Content-Length": info.size, "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" })
    if (method === "HEAD") return res.end()
    await pipeline(createReadStream(file), res)
  }
  const server = http.createServer({ requestTimeout: 30000, headersTimeout: 10000, maxHeaderSize: 16384 }, (req, res) => {
    void route(req, res).catch(cause => {
      if (!res.headersSent && !res.destroyed) fail(res, 500, "request", "Frontend request failed", cause)
      else res.destroy()
    })
  })
  await new Promise((done, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); done() })
  })
  origin = "http://127.0.0.1:" + server.address().port
  const query = (childMode ? "hh_chat_surface=" + surfaceId : "hh_workspace_frontend=1&embedded=1") + "&cap=" + cap
  const url = origin + (childMode ? "/index.html?" : "/chat-container.html?") + query
  const navigationUrl = childMode ? undefined : origin + "/navigation.html?" + query
  let closePromise
  return { origin, url, ...(childMode ? {} : { navigationUrl }), close: () => {
    if (!closePromise) {
      if (renderer) disconnect(renderer)
      for (const stream of headerStreams) stream.destroy()
      headerStreams.clear()
      const httpClosed = new Promise((done, reject) => server.close(error => error ? reject(error) : done()))
      server.closeAllConnections()
      closePromise = Promise.all([httpClosed, surfaces?.close()]).then(() => undefined)
    }
    return closePromise
  } }
}

async function main() {
  const args = process.argv.slice(2)
  const values = new Map()
  let supervised = false
  let serviceReady = false
  while (args.length) {
    const key = args.shift()
    if (key === "--supervised" && !supervised) {
      supervised = true
      continue
    }
    if (key === "--service-ready" && !serviceReady) { serviceReady=true;continue }
    if (!["--workspace-url", "--assets", "--port", "--control-token", "--conversation-id", "--surface-id"].includes(key)
      || values.has(key) || !args.length) throw new Error("Invalid CLI arguments")
    values.set(key, args.shift())
  }
  const port = values.get("--port") ?? "0"
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error("Invalid port")
  const conversationId = values.get("--conversation-id")
  const surfaceId = values.get("--surface-id")
  const childMode = conversationId !== undefined || surfaceId !== undefined
  if (supervised && childMode) throw new Error("Child mode already has parent IPC supervision")
  let service
  let shutdownRequested = false
  let shutdownPromise
  const shutdown = async () => {
    shutdownRequested = true
    if (!service) {
      if (childMode) process.exit(0)
      return
    }
    if (!shutdownPromise) shutdownPromise = (async () => {
      try {
        await service.close()
        if (childMode || supervised) process.exit(0)
      } catch (cause) {
        process.stderr.write(String(cause.message) + "\n")
        process.exit(1)
      }
    })()
    await shutdownPromise
  }
  if (childMode) {
    if (!process.connected || !process.send) throw new Error("Child requires parent IPC")
    process.once("disconnect", () => { void shutdown() })
  }
  if (supervised) {
    process.stdin.once("end", () => { void shutdown() })
    process.stdin.once("close", () => { void shutdown() })
    process.stdin.once("error", () => { void shutdown() })
    process.stdin.resume()
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void shutdown() })
  service = await startWorkspaceFrontend({ workspaceUrl: values.get("--workspace-url"),
    assets: values.get("--assets"), controlToken: values.get("--control-token"), port: Number(port),
    conversationId, surfaceId, vendorGrants:childMode?{}:Object.fromEntries([
      ["codex-gateway",process.env.HH_CODEX_FRONTEND_GRANT],["antigravity",process.env.HH_ANTIGRAVITY_FRONTEND_GRANT]
    ].filter(([,token])=>token!==undefined)) })
  if (shutdownRequested) return shutdown()
  if (childMode) {
    if (!process.connected) return shutdown()
    process.send({ kind: "ready", conversationId, surfaceId, pid: process.pid, url: service.url },
      error => { if (error) void shutdown() })
  } else process.stdout.write(JSON.stringify({ ...(serviceReady?{type:"workspace_frontend_ready"}:{}),url: service.url, origin: service.origin, navigationUrl: service.navigationUrl }) + "\n")
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(cause => {
    if (process.connected && process.send) {
      process.send({ kind: "startup_error", message: String(cause.message), code: cause.code ?? null },
        () => process.exit(1))
    } else {
      process.stderr.write(String(cause.message) + "\n")
      process.stdin.pause()
      process.exitCode = 1
    }
  })
}
