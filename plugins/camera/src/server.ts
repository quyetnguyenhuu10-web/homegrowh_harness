import { randomBytes, randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import WebSocket, { WebSocketServer } from "ws"

type Page = { prefix: string; rendererOrigin: string }
type Pending = { id: string; timeout: ReturnType<typeof setTimeout>; startedAt: number }
type Image = { id: string; bytes: Buffer; revision: number; receivedAt: string }
type IncomingImage = {
  id: string; size: number; received: number; chunks: Buffer[]
  ackBytes: number | null; nextAck: number
}
type Payload = Record<string, unknown>
const CAMERA_CONTROL_RANGES: Record<string, readonly [number, number]> = {
  brightness: [-2, 2], contrast: [-2, 2], saturation: [-2, 2],
  sharpness: [-2, 2], denoise: [0, 8], ae_level: [-2, 2],
  aec2: [0, 1], awb: [0, 1], aec: [0, 1], agc: [0, 1],
  aec_value: [0, 1200], agc_gain: [0, 30], night_mode: [0, 1],
  gain_ceiling_x: [8, 63],
}
type ControlPending = { id: string; resolve: (result: boolean) => void; timeout: ReturnType<typeof setTimeout> }

const MAX_JPEG = 5 * 1024 * 1024
const MAX_PREVIEW_JPEG = 192 * 1024
const IDLE_IMAGE_TIMEOUT_MS = 30_000
const MAX_CAPTURE_DURATION_MS = 180_000
const PORT = process.env.HH_CAMERA_PORT === undefined ? 18765 : Number(process.env.HH_CAMERA_PORT)
// A separate device-only socket on a private LAN address. Never expose the
// privileged panel API on LAN, and do not configure router port forwarding.
const DEVICE_PORT = process.env.HH_CAMERA_DEVICE_PORT === undefined
  ? (PORT === 0 ? 0 : 18766)
  : Number(process.env.HH_CAMERA_DEVICE_PORT)
const validRecord = (value: unknown): value is Payload =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function lanAddresses(): string[] {
  const addresses: string[] = []
  for (const [name, infos] of Object.entries(networkInterfaces())) {
    if (/tailscale|loopback|virtual|vmware|hyper-v/i.test(name)) continue
    for (const info of infos || []) {
      if (info.family !== "IPv4" || info.internal ||
        !/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(info.address))
        continue
      addresses.push(info.address)
    }
  }
  return addresses
}

function respond(res: ServerResponse, status: number, value: unknown, error: unknown = null): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  })
  res.end(JSON.stringify({ value, error }))
}

export type CameraServer = {
  open(instanceId: string, rendererOrigin: string): { ready: true; url: string }
  closePage(instanceId: string): void
  close(): Promise<void>
}

/** Private transport. The Host owns the panel; only this plugin owns device traffic. */
/** The camera plugin's Public owner supplies the canonical six-field error
 * normalizer. This private device transport does not resolve shared error
 * modules or alter the original HTTP cause. */
export async function startCameraServer(assets: string,
  normalize_error: (cause: unknown, context: { source: string; operation: string }) => unknown,
): Promise<CameraServer> {
  if (!Number.isSafeInteger(PORT) || PORT < 0 || PORT > 65535 ||
    !Number.isSafeInteger(DEVICE_PORT) || DEVICE_PORT < 0 || DEVICE_PORT > 65535 ||
    (PORT !== 0 && PORT === DEVICE_PORT))
    throw Error("Invalid camera HTTP/device listener ports")
  const deviceBind = process.env.HH_CAMERA_DEVICE_BIND ||
    (PORT === 0 ? "127.0.0.1" : lanAddresses()[0] || "127.0.0.1")
  const pages = new Map<string, Page>()
  // MJPEG is relayed on the existing localhost-only panel server. The ESP32
  // never opens an unauthenticated public HTTP stream.
  const previewSubscribers = new Map<ServerResponse, { prefix: string; blocked: boolean }>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_JPEG + 4096, perMessageDeflate: false })
  let device: WebSocket | null = null
  let deviceName = ""
  let deviceCameraReady: boolean | null = null
  let deviceCameraError = ""
  let deviceAutofocus: string | null = null
  let awaiting: IncomingImage | null = null
  let pending: Pending | null = null
  let image: Image | null = null
  let lastError = ""
  let lastCaptureDiagnostic = ""
  let cameraAdjustments: Record<string, number> | null = null
  let pendingControl: ControlPending | null = null
  let previewSupported = false
  let previewEnabled = false
  let previewCommandStarted = false
  let expectedPreviewBytes: number | null = null
  let previewRevision = 0
  let revision = 0
  let stopped = false

  function failPendingControl(): void {
    if (!pendingControl) return
    const current = pendingControl
    pendingControl = null
    clearTimeout(current.timeout)
    current.resolve(false)
  }

  function failPending(message: string): void {
    if (pending) clearTimeout(pending.timeout)
    pending = null
    awaiting = null
    lastError = message
  }
  function renewPendingTimeout(): void {
    if (!pending) return
    clearTimeout(pending.timeout)
    const elapsed = Date.now() - pending.startedAt
    const remaining = MAX_CAPTURE_DURATION_MS - elapsed
    if (remaining <= 0) {
      failPending("Truyền ảnh quá 3 phút"); return
    }
    pending.timeout = setTimeout(() => failPending(
      "Không nhận thêm dữ liệu ảnh trong 30 giây"
    ), Math.min(IDLE_IMAGE_TIMEOUT_MS, remaining))
  }
  function connected(): boolean {
    return !!device && device.readyState === WebSocket.OPEN
  }
  function updatePreviewSubscription(): void {
    if (!connected() || !previewSupported) return
    const shouldRun = previewSubscribers.size > 0
    if (shouldRun === previewCommandStarted) return
    previewCommandStarted = shouldRun
    device!.send(JSON.stringify({ type: shouldRun ? "preview_start" : "preview_stop" }))
  }
  function broadcastPreview(jpeg: Buffer): void {
    const prefix = Buffer.from("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " +
      jpeg.length + "\r\n\r\n")
    const chunk = Buffer.concat([prefix, jpeg, Buffer.from("\r\n")])
    for (const [response, subscriber] of previewSubscribers) {
      if (subscriber.blocked || response.destroyed || response.writableEnded) continue
      if (!response.write(chunk)) {
        subscriber.blocked = true
        response.once("drain", () => { subscriber.blocked = false })
      }
    }
  }
  function status(port: number): object {
    const devicePort = (deviceHttp.address() as AddressInfo).port
    const ips = deviceBind === "0.0.0.0" ? lanAddresses() :
      deviceBind === "127.0.0.1" ? [] : [deviceBind]
    return {
      connected: connected(), deviceName, cameraReady: deviceCameraReady,
      cameraError: deviceCameraError,
      autofocus: deviceAutofocus,
      pendingRequestId: pending?.id ?? null,
      imageTransferBytes: awaiting?.received ?? 0,
      imageTransferTotal: awaiting?.size ?? 0,
      imageRevision: image?.revision ?? 0, receivedAt: image?.receivedAt ?? null,
      imageBytes: image?.bytes.length ?? 0, lastError,
      lastCaptureDiagnostic,
      cameraAdjustments,
      controlBusy: pendingControl !== null,
      previewSupported, previewEnabled, previewRevision,
      deviceUrl: "ws://127.0.0.1:" + devicePort + "/device",
      lanUrls: ips.map(ip => "ws://" + ip + ":" + devicePort + "/device"),
      devicePort,
    }
  }
  function handleDeviceMessage(socket: WebSocket, message: Buffer, binary: boolean): void {
    if (socket !== device || stopped) return
    if (binary) {
      if (expectedPreviewBytes !== null) {
        const expected = expectedPreviewBytes
        expectedPreviewBytes = null
        if (message.length === expected && message.length >= 4 &&
          message[0] === 0xff && message[1] === 0xd8 &&
          message[message.length - 2] === 0xff && message[message.length - 1] === 0xd9) {
          previewRevision++
          if (previewSubscribers.size) broadcastPreview(message)
        }
        return
      }
      const meta = awaiting
      if (!meta || !pending || meta.id !== pending.id) {
        failPending("Ảnh không khớp yêu cầu chụp"); return
      }
      // Accept either the legacy single binary message or a sequence of
      // smaller binary messages. Do not require ESP32 to buffer/send a multi-MB
      // WebSocket message in one blocking write.
      if (message.length === 0 || meta.received + message.length > meta.size) {
        failPending("Dữ liệu ảnh vượt quá kích thước JPEG đã khai báo"); return
      }
      meta.chunks.push(Buffer.from(message))
      meta.received += message.length
      renewPendingTimeout()
      if (!pending) return
      if (meta.received < meta.size) {
        // Version 2: ACK after a bounded batch, not every 8KB chunk.
        // Older devices without ackBytes retain their old per-chunk ACK.
        if (meta.ackBytes === null || meta.received >= meta.nextAck) {
          if (meta.ackBytes !== null) meta.nextAck += meta.ackBytes
          socket.send(JSON.stringify({
            type: "image_chunk_ack", requestId: meta.id, received: meta.received,
          }))
        }
        return
      }
      const jpeg = meta.chunks.length === 1 ? meta.chunks[0] : Buffer.concat(meta.chunks, meta.size)
      awaiting = null
      if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 ||
        jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) {
        failPending("Ảnh JPEG không hợp lệ"); return
      }
      const id = pending.id
      clearTimeout(pending.timeout)
      pending = null
      image = { id, bytes: jpeg, revision: ++revision, receivedAt: new Date().toISOString() }
      lastError = ""
      socket.send(JSON.stringify({ type: "image_ack", requestId: id }))
      return
    }
    if (message.length > 4096) { failPending("Gói điều khiển quá lớn"); return }
    let value: unknown
    try { value = JSON.parse(message.toString("utf8")) }
    catch { failPending("Thông điệp JSON không hợp lệ"); return }
    if (!validRecord(value)) return
    if (value.type === "ready") {
      deviceName = typeof value.name === "string" ? value.name.slice(0, 80) : "ESP32-S3"
      deviceCameraReady = typeof value.cameraReady === "boolean" ? value.cameraReady : null
      deviceCameraError = typeof value.cameraError === "string" ? value.cameraError.slice(0, 160) : ""
      deviceAutofocus = typeof value.autofocus === "string" &&
        ["active", "init_failed", "driver_disabled", "unsupported_sensor", "not_initialized"].includes(value.autofocus) ?
        value.autofocus : null
    } else if (value.type === "preview_status") {
      previewSupported = value.supported === true
      previewEnabled = value.enabled === true
      updatePreviewSubscription()
    } else if (value.type === "preview_frame") {
      if (typeof value.size !== "number" || !Number.isInteger(value.size) ||
        value.size < 4 || value.size > MAX_PREVIEW_JPEG || expectedPreviewBytes !== null) {
        socket.close(1002, "Invalid preview frame metadata")
        return
      }
      expectedPreviewBytes = value.size
    } else if (value.type === "camera_settings") {
      if (!validRecord(value.values)) return
      const settings: Record<string, number> = {}
      for (const [name, range] of Object.entries(CAMERA_CONTROL_RANGES)) {
        const v = value.values[name]
        if (typeof v === "number" && Number.isInteger(v) && v >= range[0] && v <= range[1])
          settings[name] = v
      }
      if (Object.keys(settings).length) cameraAdjustments = settings
    } else if (value.type === "camera_control_ack") {
      if (pendingControl && pendingControl.id === value.requestId) {
        const previous = pendingControl
        pendingControl = null
        clearTimeout(previous.timeout)
        previous.resolve(value.ok === true)
      }
    } else if (value.type === "capture_diag") {
      if (pending && value.requestId === pending.id && typeof value.diagnostic === "string")
        lastCaptureDiagnostic = value.diagnostic.slice(0, 240)
    } else if (value.type === "image") {
      if (!pending || value.requestId !== pending.id || !Number.isInteger(value.size) ||
        typeof value.size !== "number" || value.size < 4 || value.size > MAX_JPEG ||
        value.contentType !== "image/jpeg" || awaiting) {
        failPending("Metadata ảnh không khớp lệnh chụp"); return
      }
      const ackBytes = value.ackBytes === undefined ? null : value.ackBytes
      if (ackBytes !== null && (
        typeof ackBytes !== "number" || !Number.isInteger(ackBytes) ||
        ackBytes < 8 * 1024 || ackBytes > 256 * 1024 ||
        ackBytes % (8 * 1024) !== 0)) {
        failPending("Khoảng xác nhận JPEG không hợp lệ"); return
      }
      awaiting = {
        id: pending.id, size: value.size, received: 0, chunks: [],
        ackBytes, nextAck: ackBytes ?? 0,
      }
      if (typeof value.diagnostic === "string")
        lastCaptureDiagnostic = value.diagnostic.slice(0, 240)
      renewPendingTimeout()
    } else if (value.type === "error" && pending && value.requestId === pending.id) {
      failPending(typeof value.message === "string" ? value.message.slice(0, 200) : "Camera báo lỗi")
    }
  }

  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url || "/", "http://127.0.0.1")
      const page = [...pages.values()].find(item => url.pathname.startsWith(item.prefix))
      if (!page) { respond(res, 404, null); return }
      const path = url.pathname.slice(page.prefix.length)
      if (req.headers.origin && req.headers.origin !== page.rendererOrigin) {
        respond(res, 403, null); return
      }
      res.setHeader("Access-Control-Allow-Origin", page.rendererOrigin)
      res.setHeader("Vary", "Origin")
      if (req.method === "OPTIONS" && (path === "capture" || path === "control")) {
        res.setHeader("Access-Control-Allow-Methods", "POST")
        res.setHeader("Access-Control-Allow-Headers", "content-type")
        res.writeHead(204); res.end(); return
      }
      if (req.method === "GET" && path === "status") {
        respond(res, 200, status((http.address() as AddressInfo).port)); return
      }
      if (req.method === "GET" && path === "stream") {
        res.writeHead(200, {
          "Content-Type": "multipart/x-mixed-replace; boundary=frame",
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
        })
        res.flushHeaders()
        previewSubscribers.set(res, { prefix: page.prefix, blocked: false })
        res.on("close", () => {
          previewSubscribers.delete(res)
          updatePreviewSubscription()
        })
        updatePreviewSubscription()
        return
      }
      if (req.method === "POST" && path === "capture") {
        if (!req.headers["content-type"]?.startsWith("application/json")) {
          respond(res, 415, null); return
        }
        if (!connected()) { respond(res, 409, null, "ESP32 chưa kết nối"); return }
        if (pending || pendingControl) {
          respond(res, 409, null, "Camera đang chụp hoặc thay đổi thông số"); return
        }
        const id = randomUUID()
        lastError = ""
        lastCaptureDiagnostic = ""
        const timeout = setTimeout(() => failPending("Không nhận được phản hồi từ ESP32 trong 30 giây"),
          IDLE_IMAGE_TIMEOUT_MS)
        pending = { id, timeout, startedAt: Date.now() }
        device!.send(JSON.stringify({ type: "capture", requestId: id }), cause => {
          if (cause && pending?.id === id) failPending("Không gửi được lệnh: " + cause.message)
        })
        respond(res, 200, { requestId: id }); return
      }
      if (req.method === "POST" && path === "control") {
        if (!req.headers["content-type"]?.startsWith("application/json")) {
          respond(res, 415, null); return
        }
        if (!connected() || deviceCameraReady === false) {
          respond(res, 409, null, "ESP32 chưa sẵn sàng"); return
        }
        if (pending || awaiting || pendingControl) {
          respond(res, 409, null, "Camera đang chụp, truyền ảnh hoặc thay đổi thông số"); return
        }
        if (!cameraAdjustments) {
          respond(res, 409, null, "Firmware chưa hỗ trợ bảng điều chỉnh camera"); return
        }
        let input = ""
        for await (const chunk of req) {
          input += chunk.toString("utf8")
          if (input.length > 256) { respond(res, 413, null, "Yêu cầu quá lớn"); return }
        }
        let parsed: unknown
        try { parsed = JSON.parse(input) } catch { respond(res, 400, null, "JSON không hợp lệ"); return }
        if (!validRecord(parsed) || typeof parsed.name !== "string" ||
          !Object.hasOwn(CAMERA_CONTROL_RANGES, parsed.name) ||
          typeof parsed.value !== "number" || !Number.isInteger(parsed.value)) {
          respond(res, 400, null, "Thông số camera không hợp lệ"); return
        }
        const [minimum, maximum] = CAMERA_CONTROL_RANGES[parsed.name]
        if (parsed.value < minimum || parsed.value > maximum) {
          respond(res, 400, null, "Giá trị camera vượt giới hạn"); return
        }
        const id = randomUUID()
        const deviceSocket = device!
        const ok = await new Promise<boolean>(resolve => {
          const timeout = setTimeout(failPendingControl, 6000)
          pendingControl = { id, resolve, timeout }
          deviceSocket.send(JSON.stringify({
            type: "camera_control", requestId: id, name: parsed.name, value: parsed.value,
          }), error => { if (error) failPendingControl() })
        })
        if (!ok) { respond(res, 502, null, "ESP32 từ chối thông số hoặc không xác nhận"); return }
        respond(res, 200, { name: parsed.name, value: parsed.value }); return
      }
      if (req.method === "GET" && path === "image") {
        if (!image) { respond(res, 404, null); return }
        res.writeHead(200, {
          "Content-Type": "image/jpeg", "Content-Length": image.bytes.length,
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
        })
        res.end(image.bytes); return
      }
      const files: Record<string, string> = {
        "panel.html": "text/html; charset=utf-8",
        "embedded.js": "text/javascript; charset=utf-8",
        "embedded.css": "text/css; charset=utf-8",
      }
      if (req.method !== "GET" || !Object.hasOwn(files, path)) {
        respond(res, 404, null); return
      }
      const bytes = await readFile(join(assets, path))
      res.writeHead(200, {
        "Content-Type": files[path], "Content-Length": bytes.length,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'",
      })
      res.end(bytes)
    })().catch(cause => {
      if (!res.headersSent) respond(res, 500, null,
        normalize_error(cause, { source: "camera", operation: "http" }))
      else res.destroy()
    })
  })

  const deviceHttp = createServer((_request, response) => {
    response.writeHead(404, { "Cache-Control": "no-store", "Content-Type": "text/plain" })
    response.end("Not found")
  })
  const acceptDeviceUpgrade = (request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const url = new URL(request.url || "/", "http://127.0.0.1")
    // arduinoWebSockets (Markus Sattler) sends "Origin: file://" by default,
    // even for a device client. Accept that exact built-in header, but reject
    // browser origins (http/https/null) on the unauthenticated LAN prototype.
    const origin = request.headers.origin
    if (url.pathname !== "/device" || (origin !== undefined && origin !== "file://")) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws, request))
  }
  // Avoid another bypass: the LAN-only device transport is the *sole* upgrade endpoint.
  deviceHttp.on("upgrade", acceptDeviceUpgrade)
  wss.on("connection", socket => {
    if (device) {
      failPending("ESP32 đã kết nối lại")
      failPendingControl()
      device.close(1001, "New camera connection")
    }
    device = socket
    deviceName = "ESP32-S3"
    deviceCameraReady = null
    deviceCameraError = ""
    deviceAutofocus = null
    lastError = ""
    lastCaptureDiagnostic = ""
    cameraAdjustments = null
    previewSupported = false
    previewEnabled = false
    previewCommandStarted = false
    expectedPreviewBytes = null
    socket.on("message", (payload, binary) => {
      const bytes = Buffer.isBuffer(payload) ? payload :
        Array.isArray(payload) ? Buffer.concat(payload) : Buffer.from(payload)
      handleDeviceMessage(socket, bytes, binary)
    })
    socket.on("error", cause => {
      if (socket === device) {
        failPending("Kết nối ESP32 lỗi: " + cause.message)
        failPendingControl()
      }
    })
    socket.on("close", () => {
      if (socket !== device) return
      device = null
      deviceName = ""
      deviceCameraReady = null
      deviceCameraError = ""
      deviceAutofocus = null
      cameraAdjustments = null
      previewSupported = false
      previewEnabled = false
      previewCommandStarted = false
      expectedPreviewBytes = null
      failPendingControl()
      failPending("ESP32 đã ngắt kết nối")
    })
  })
  const listen = async (server: typeof http, port: number, bind: string): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, bind, () => { server.off("error", reject); resolve() })
    })
  }
  try {
    await listen(http, PORT, "127.0.0.1")
    await listen(deviceHttp, DEVICE_PORT, deviceBind)
  } catch (cause) {
    http.close()
    deviceHttp.close()
    wss.close()
    throw cause
  }
  const port = (http.address() as AddressInfo).port
  return {
    open(instanceId, rendererOrigin) {
      const prefix = "/" + randomBytes(24).toString("hex") + "/"
      pages.set(instanceId, { prefix, rendererOrigin: rendererOrigin === "self" ? "http://127.0.0.1:" + port : rendererOrigin })
      return { ready: true, url: "http://127.0.0.1:" + port + prefix + "panel.html" }
    },
    closePage(instanceId) {
      const page = pages.get(instanceId)
      if (!page) return
      pages.delete(instanceId)
      for (const [response, subscriber] of previewSubscribers) {
        if (subscriber.prefix === page.prefix) response.end()
      }
    },
    async close() {
      if (stopped) return
      stopped = true
      failPendingControl()
      if (pending) clearTimeout(pending.timeout)
      pending = null
      awaiting = null
      for (const response of previewSubscribers.keys()) response.end()
      previewSubscribers.clear()
      pages.clear()
      for (const client of wss.clients) client.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
      http.closeAllConnections()
      deviceHttp.closeAllConnections()
      await Promise.all([http, deviceHttp].map(server =>
        new Promise<void>((resolve, reject) => server.close(cause => cause ? reject(cause) : resolve()))))
    },
  }
}
