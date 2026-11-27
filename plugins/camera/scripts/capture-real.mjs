// Physical end-to-end check: real ESP32-S3 -> local WebSocket -> JPEG file.
// Run only with the regular Camera plugin worker stopped (ports 18765/18766 free).
import { createRequire } from "node:module"
import { writeFile } from "node:fs/promises"
import { parse, resolve, join } from "node:path"

const require = createRequire(import.meta.url)
const { application: plugin } = require("../dist/plugin.cjs")
const origin = "http://127.0.0.1:30987"
const out = resolve(process.argv[2] || "camera-real.jpg")
const count = Number(process.argv[3] || "1")
if (!Number.isSafeInteger(count) || count < 1 || count > 10)
  throw Error("Capture count must be between 1 and 10")
const pauseBetweenShotsMs = Number(process.argv[4] || "0")
if (!Number.isSafeInteger(pauseBetweenShotsMs) ||
    pauseBetweenShotsMs < 0 || pauseBetweenShotsMs > 60000)
  throw Error("Pause between real captures must be 0..60000 milliseconds")
const sleep = ms => new Promise(done => setTimeout(done, ms))
let started = false
try {
  const page = await plugin.request("open", {
    instanceId: "live-camera-check", rendererOrigin: origin,
  })
  started = true
  const headers = { Origin: origin }
  const url = page.url
  const api = async path => {
    const res = await fetch(new URL(path, url), { headers, cache: "no-store" })
    const body = await res.json()
    if (!res.ok) throw Error(path + ": " + JSON.stringify(body.error))
    return body.value
  }
  console.log("Waiting for physical ESP32-S3 to connect...")
  let status
  for (let i = 0; i < 200; ++i) {
    status = await api("status")
    if (status.connected && status.cameraReady === true) break
    if (status.connected && status.cameraReady === false)
      throw Error("Physical camera initialization failed: " + status.cameraError)
    await sleep(300)
  }
  if (!status.connected || status.cameraReady !== true)
    throw Error("ESP32-S3 did not become camera-ready after 60s; connected=" +
      status.connected + ", cameraReady=" + status.cameraReady + ", error=" + status.cameraError)
  console.log("ESP32 connected:", status.deviceName)
  for (let shot = 1; shot <= count; ++shot) {
    if (shot > 1 && pauseBetweenShotsMs) {
      console.log("Idle before next real capture:", pauseBetweenShotsMs, "ms")
      await sleep(pauseBetweenShotsMs)
    }
    const previousRevision = status.imageRevision
    console.log("Real capture", shot, "of", count)
    const response = await fetch(new URL("capture", url), {
    method: "POST", cache: "no-store",
    headers: { ...headers, "Content-Type": "application/json" }, body: "{}",
    })
    const capture = await response.json()
    if (!response.ok) throw Error("Capture request failed: " + JSON.stringify(capture.error))
    console.log("Capture sent:", capture.value.requestId)
    let lastProgress = -1
    for (let i = 0; i < 400; ++i) {
    status = await api("status")
    if (status.imageRevision > previousRevision) break
    if (!status.pendingRequestId) throw Error("Capture failed: " + status.lastError)
    if (status.imageTransferBytes !== lastProgress) {
      lastProgress = status.imageTransferBytes
      if (lastProgress > 0)
        console.log("JPEG:", status.imageTransferBytes, "/", status.imageTransferTotal)
    }
    await sleep(300)
    }
    if (status.imageRevision <= previousRevision) throw Error("Image transfer timed out")
    const image = await fetch(new URL("image", url), { headers, cache: "no-store" })
    if (!image.ok) throw Error("Cannot download real JPEG: HTTP " + image.status)
    const data = Buffer.from(await image.arrayBuffer())
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 ||
      data[data.length - 2] !== 0xff || data[data.length - 1] !== 0xd9)
      throw Error("Returned bytes are not a complete JPEG")
    const parsed = parse(out)
    const target = count === 1 ? out : join(parsed.dir, parsed.name + "-" + shot + parsed.ext)
    await writeFile(target, data, { flag: "wx" })
    console.log("REAL_JPEG_OK", shot, target, data.length, "bytes")
  }
} finally {
  if (started) await plugin.request("uninstall")
}
