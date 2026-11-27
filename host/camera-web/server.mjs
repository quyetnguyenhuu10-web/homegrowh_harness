import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { networkInterfaces } from "node:os"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { once } from "node:events"
import { events } from "./src/sse.mjs"

export const MODEL = "codex/gpt-6.1-sol"
const MAX_BODY = 32 * 1024 * 1024
const MAX_IMAGES = 16
const MAX_IMAGE = 5 * 1024 * 1024
const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.mjs": ["app.mjs", "text/javascript; charset=utf-8"],
  "/sse.mjs": ["sse.mjs", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
}
const security = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}
const fail = (status, message) => Object.assign(Error(message), {status})
function providerMessage(value) {
  const candidate = value?.error?.message || value?.response?.error?.message || value?.message
  // Do not expose upstream request bodies, credentials, or opaque data.
  return typeof candidate === "string" ? candidate.slice(0,350).replace(/[\r\n]/g," ") : ""
}
async function readVendorError(response) {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (text.length < 65536) {
      const {value,done} = await reader.read()
      if (done) break
      text += decoder.decode(value,{stream:true})
    }
    try { return providerMessage(JSON.parse(text)) } catch { return "" }
  } finally {
    try { await reader.cancel() } catch {}
    reader.releaseLock()
  }
}
function json(res, status, value) {
  res.writeHead(status, {...security, "Content-Type":"application/json; charset=utf-8"})
  res.end(JSON.stringify(value))
}
function matches(actual, expected) {
  const a = Buffer.from(actual || ""), b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a,b)
}
async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || ""))
    throw fail(415,"Yêu cầu phải là JSON.")
  if (Number(req.headers["content-length"]) > MAX_BODY) throw fail(413,"Ảnh vượt giới hạn.")
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw fail(413,"Ảnh vượt giới hạn.")
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) }
  catch { throw fail(400,"JSON không hợp lệ.") }
}
export function requestPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(k => k !== "images" && k !== "prompt")
      || !Array.isArray(value.images) || !value.images.length || value.images.length > MAX_IMAGES)
    throw fail(400,"Chọn từ 1 đến 16 ảnh.")
  if (value.prompt !== undefined && (typeof value.prompt !== "string" || value.prompt.length > 4000))
    throw fail(400,"Nội dung yêu cầu không hợp lệ.")
  const content = [{type:"input_text", text:value.prompt?.trim() || "Đọc kỹ tất cả các ảnh và trả lời nội dung hoặc câu hỏi trong ảnh bằng tiếng Việt. Nếu ảnh không rõ, hãy nói rõ phần không đọc được."}]
  let total = 0
  for (const image of value.images) {
    if (typeof image !== "string") throw fail(400,"Ảnh không hợp lệ.")
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image)
    if (!m || m[2].length % 4 !== 0) throw fail(400,"Chỉ hỗ trợ JPEG, PNG hoặc WebP.")
    const bytes = Buffer.from(m[2],"base64")
    const magic = m[1] === "jpeg" ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 :
      m[1] === "png" ? bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) :
      bytes.subarray(0,4).toString() === "RIFF" && bytes.subarray(8,12).toString() === "WEBP"
    if (!magic || bytes.toString("base64") !== m[2]) throw fail(400,"Dữ liệu ảnh không hợp lệ.")
    total += bytes.length
    if (bytes.length > MAX_IMAGE || total > 22 * 1024 * 1024) throw fail(413,"Ảnh vượt giới hạn.")
    content.push({type:"input_image",image_url:image})
  }
  return {model:MODEL,stream:true,store:false,tools:[],tool_choice:"none",
    reasoning:{effort:"medium"},input:[{role:"user",content}]}
}
function endpoint(value) {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname))))
    throw Error("Vendor URL phải dùng HTTPS hoặc loopback HTTP.")
  return new URL("/v1/responses",url).href
}
export function createCameraServer({vendorUrl="http://127.0.0.1:20128", vendorKey, accessToken=randomBytes(32).toString("base64url"), fetchImpl=fetch, publicOrigin, lanAddress, tls}={}) {
  if (typeof vendorKey !== "string" || vendorKey.length < 32) throw Error("Thiếu khóa Vendor hợp lệ.")
  if (typeof accessToken !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(accessToken))
    throw Error("Khóa Camera Web không hợp lệ.")
  const upstream = endpoint(vendorUrl)
  const allowedOrigin = publicOrigin ? new URL(publicOrigin).origin : undefined
  if (allowedOrigin && !allowedOrigin.startsWith("https://")) throw Error("Public origin phải dùng HTTPS.")
  let active = 0
  const handler = async (req,res) => {
    // Mobile browsers may append a query parameter when opening a shared link.
    // Route static assets by pathname, not the raw request target.
    let pathname
    try {
      if (!req.url?.startsWith("/") || req.url.startsWith("//")) throw Error("Invalid URL")
      pathname = new URL(req.url,"http://localhost").pathname
    } catch { return json(res,400,{error:"Đường dẫn không hợp lệ."}) }
    if (req.method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204,security)
      res.end()
      return
    }
    if (req.method === "GET" && Object.hasOwn(assets,pathname)) {
      try {
        const [file,type] = assets[pathname]
        const body = await readFile(new URL("./src/"+file,import.meta.url))
        res.writeHead(200,{...security,"Content-Type":type})
        res.end(body)
      } catch { json(res,500,{error:"Không tải được giao diện."}) }
      return
    }
    if (req.method !== "POST" || req.url !== "/api/infer") return json(res,404,{error:"Không tìm thấy."})
    if (!matches(req.headers.authorization,"Bearer "+accessToken)) return json(res,401,{error:"Liên kết truy cập không hợp lệ."})
    const origin = req.headers.origin
    const host = req.headers.host
    const loopback = /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host || "")
    const lanHost = lanAddress && host === lanAddress+":"+server.address()?.port
    const localOrigin = (tls ? "https://" : "http://")+host
    if (origin && origin !== allowedOrigin && !((loopback || lanHost) && origin === localOrigin))
      return json(res,403,{error:"Nguồn truy cập không được phép."})
    if (active >= 2) return json(res,429,{error:"Đang xử lý yêu cầu khác."})
    active++
    const abort = new AbortController()
    const close = () => { if (!res.writableEnded) abort.abort() }
    res.once("close",close)
    const timer = setTimeout(() => abort.abort(), 5 * 60 * 1000)
    const emit = async value => {
      if (abort.signal.aborted || res.destroyed) throw Error("Cancelled")
      if (!res.write("data: "+JSON.stringify(value)+"\n\n")) await once(res,"drain",{signal:abort.signal})
    }
    try {
      const payload = requestPayload(await readJson(req))
      if (abort.signal.aborted) return
      // No conversation identity, previous response, or prompt cache key.
      const response = await fetchImpl(upstream,{method:"POST",redirect:"error",signal:abort.signal,
        headers:{Authorization:"Bearer "+vendorKey,"Content-Type":"application/json",Accept:"text/event-stream"},
        body:JSON.stringify(payload)})
      if (!response.ok) {
        const detail = await readVendorError(response)
        throw fail(502,"Vendor HTTP "+response.status+(detail ? ": "+detail : "."))
      }
      const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "missing"
      if (!response.body) throw fail(502,"Vendor không trả response body.")
      // Match lib/model_protocol/src/endpoint_client/sse.cpp: any 2xx body is
      // consumed as SSE, regardless of the upstream Content-Type. Success
      // requires a real terminal frame, never a MIME header or transport EOF.
      res.writeHead(200,{...security,"Content-Type":"text/event-stream; charset=utf-8","X-Accel-Buffering":"no"})
      res.flushHeaders()
      let completed = false, hasText = false, received = false
      try {
      for await (const event of events(response.body)) {
        received = true
        if (event.error != null)
          throw fail(502,"Model trả lỗi"+(providerMessage(event) ? ": "+providerMessage(event) : "."))
        if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
          hasText ||= !!event.delta
          await emit({type:"delta",text:event.delta})
        } else if (["response.failed","response.incomplete","error"].includes(event.type)) {
          throw fail(502,"Model không hoàn tất ("+event.type+")"+(providerMessage(event) ? ": "+providerMessage(event) : "."))
        } else if (event.type === "response.completed") {
          if (event.response?.status && event.response.status !== "completed")
            throw fail(502,"Model trả terminal status không thành công.")
          if (!hasText) {
            const text = (event.response?.output || []).flatMap(i => i.content || []).filter(p => p.type === "output_text").map(p => p.text || "").join("\n")
            if (text) await emit({type:"delta",text})
          }
          completed = true
          await emit({type:"done"})
          break
        }
      }
      } catch(error) {
        if (error.status || abort.signal.aborted) throw error
        throw fail(502,"SSE Vendor không hợp lệ (Content-Type: "+mime+").")
      }
      if (!completed) throw fail(502,received ? "Stream kết thúc trước khi model hoàn tất." :
        "Vendor HTTP "+response.status+" không có frame SSE (Content-Type: "+mime+").")
      res.end()
    } catch (error) {
      if (res.destroyed) return
      const message = error.status ? error.message : abort.signal.aborted ? "Yêu cầu đã hết thời gian." : "Không kết nối được Vendor Backend."
      if (res.headersSent) { res.end("data: "+JSON.stringify({type:"error",message})+"\n\n") }
      else json(res,error.status || 502,{error:message})
    } finally {
      clearTimeout(timer)
      res.removeListener("close",close)
      abort.abort()
      active--
    }
  }
  const server = tls ? createHttpsServer(tls,handler) : createServer(handler)
  return {server,accessToken}
}
function privateIPv4(ip) {
  return /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
}
export function selectLanAddress(interfaces=networkInterfaces(), explicit=process.env.HH_CAMERA_LAN_IP) {
  const candidates = Object.entries(interfaces).flatMap(([name,entries])=>
    (entries || []).filter(i=>i.family==="IPv4" && !i.internal && privateIPv4(i.address))
      .map(i=>({name,address:i.address})))
  if (explicit) {
    if (!candidates.some(i=>i.address===explicit)) throw Error("HH_CAMERA_LAN_IP không phải IP LAN của máy.")
    return explicit
  }
  const preferred = candidates.filter(i=>/^(wi-?fi|wlan|wireless|ethernet)(?:\s*\d+)?$/i.test(i.name))
  if (preferred.length===1) return preferred[0].address
  if (candidates.length===1) return candidates[0].address
  throw Error("Không xác định được duy nhất IP LAN; đặt HH_CAMERA_LAN_IP.")
}
export async function startCameraWeb(vendorKey = process.env.HH_CAMERA_VENDOR_KEY) {
  const port = Number(process.env.HH_CAMERA_PORT || 8787)
  const lan = process.argv.includes("--lan") || process.env.HH_CAMERA_LAN === "1"
  const lanAddress = lan ? selectLanAddress() : undefined
  const pfx = process.env.HH_CAMERA_TLS_PFX
  const tls = pfx ? {pfx:await readFile(pfx),passphrase:process.env.HH_CAMERA_TLS_PASSWORD} : undefined
  const options = {vendorKey,vendorUrl:process.env.HH_VENDOR_URL,
    accessToken:process.env.HH_CAMERA_ACCESS_TOKEN,publicOrigin:process.env.HH_CAMERA_PUBLIC_ORIGIN,tls}
  const {server,accessToken} = createCameraServer(options)
  server.listen(port,"127.0.0.1")
  await once(server,"listening")
  const scheme = tls ? "https" : "http"
  const local = scheme+"://127.0.0.1:"+server.address().port
  if (lanAddress) {
    // Separate bound socket: do not expose the application on VPN/public adapters.
    const lanServer = createCameraServer({...options,accessToken,lanAddress}).server
    try {
      lanServer.listen(server.address().port,lanAddress)
      await once(lanServer,"listening")
    } catch(error) { server.close();throw error }
    server.once("close",()=>lanServer.close())
    console.log("LAN điện thoại: "+scheme+"://"+lanAddress+":"+lanServer.address().port+"/#"+accessToken)
    if (!tls) console.log("LAN HTTP: chỉ dùng Wi-Fi tin cậy; ảnh/token không mã hóa. Camera hệ thống thay cho camera trực tiếp. Có thể cấu hình TLS PFX.")
  }
  console.log("Camera Web: "+local+"/#"+accessToken)
  console.log("Mã truy cập Camera Web: "+accessToken)
  if (process.env.HH_CAMERA_PUBLIC_ORIGIN)
    console.log("Điện thoại: "+new URL(process.env.HH_CAMERA_PUBLIC_ORIGIN).origin+"/#"+accessToken)
  return server
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  startCameraWeb().catch(() => {console.error("Không khởi động Camera Web: kiểm tra HH_CAMERA_VENDOR_KEY và cổng 8787.");process.exitCode=1})
