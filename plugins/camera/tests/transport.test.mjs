import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

const require = createRequire(import.meta.url)
const WebSocket = require("ws")

test("capture button's API sends a request and receives a correlated JPEG", async () => {
  const originalAppData = process.env.APPDATA
  const originalPort = process.env.HH_CAMERA_PORT
  const folder = await mkdtemp(join(tmpdir(), "hh-camera-test-"))
  process.env.APPDATA = folder
  process.env.HH_CAMERA_PORT = "0"
  const { plugin } = require("../dist/plugin.cjs")
  const origin = "http://127.0.0.1:30987"
  let client
  try {
    assert.deepEqual(await plugin.invoke({ api: 2 }), { pluginId: "camera", entry: "panel.html" })
    const opened = await plugin.invoke({ api: 3, input: { instanceId: "test", rendererOrigin: origin } })
    assert.equal(opened.ready, true)
    const statusUrl = new URL("status", opened.url)
    const captureUrl = new URL("capture", opened.url)
    const controlUrl = new URL("control", opened.url)
    const imageUrl = new URL("image", opened.url)
    const streamUrl = new URL("stream", opened.url)
    const opts = { headers: { Origin: origin } }

    const initial = (await (await fetch(statusUrl, opts)).json()).value
    assert.equal(initial.connected, false)
    assert.match(initial.deviceUrl, /^ws:\/\/127\.0\.0\.1:\d+\/device$/)
    assert.ok(Number.isInteger(initial.devicePort) && initial.devicePort > 0)
    assert.equal("token" in initial, false)
    assert.equal((await fetch(statusUrl, { headers: { Origin: "http://evil.local" } })).status, 403)
    assert.equal((await fetch(streamUrl, { headers: { Origin: "http://evil.local" } })).status, 403)
    assert.equal((await fetch(captureUrl, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}",
    })).status, 409)

    // Device-only LAN port must not expose the privileged panel or status API.
    const deviceEndpoint = "ws://127.0.0.1:" + initial.devicePort + "/device"
    const deviceHttp = new URL("http://127.0.0.1:" + initial.devicePort + "/status")
    assert.equal((await fetch(deviceHttp)).status, 404)
    await assert.rejects(new Promise((resolve, reject) => {
      const browserSocket = new WebSocket(deviceEndpoint, { headers: { Origin: origin } })
      browserSocket.once("open", () => { browserSocket.terminate(); resolve() })
      browserSocket.once("error", reject)
    }))
    // WebSocketsClient.h on ESP32 sends this Origin by default.
    client = new WebSocket(deviceEndpoint, { headers: { Origin: "file://" } })
    await new Promise((resolve, reject) => {
      client.once("open", resolve)
      client.once("error", reject)
    })
    client.send(JSON.stringify({ type: "ready", name: "Simulator", autofocus: "driver_disabled" }))
    const captureReceived = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Capture command never reached device")), 3000)
      client.on("message", bytes => {
        try {
          const frame = JSON.parse(bytes.toString())
          if (frame.type !== "capture") return
          clearTimeout(timer)
          resolve(frame)
        } catch (cause) { clearTimeout(timer); reject(cause) }
      })
    })
    const captureResponse = await fetch(captureUrl, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}",
    })
    assert.equal(captureResponse.status, 200)
    const requestId = (await captureResponse.json()).value.requestId
    const command = await captureReceived
    assert.equal(command.requestId, requestId)

    // Real firmware sends scene/receive-queue diagnostics before the frame
    // and JPEG/elapsed-time diagnostics with its image metadata.
    client.send(JSON.stringify({
      type: "capture_diag", requestId,
      diagnostic: "before q=0 psramKB=4096 expLines=900 gainX10=120",
    }))
    for (let i = 0; i < 30; i++) {
      const status = (await (await fetch(statusUrl, opts)).json()).value
      if (status.lastCaptureDiagnostic?.includes("expLines=900")) break
      await new Promise(resolve => setTimeout(resolve, 10))
      if (i === 29) assert.fail("Firmware capture diagnostics did not reach status")
    }
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 0xff, 0xd9])
    client.send(JSON.stringify({ type: "image", requestId, contentType: "image/jpeg",
      size: jpeg.length, diagnostic: "jpegBytes=8 elapsedMs=80 expLines=900" }))
    client.send(jpeg)
    let current
    for (let i = 0; i < 20; i++) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.imageRevision) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(current.imageRevision, 1)
    assert.equal(current.pendingRequestId, null)
    assert.equal(current.imageBytes, jpeg.length)
    assert.equal(current.lastCaptureDiagnostic, "jpegBytes=8 elapsedMs=80 expLines=900")
    assert.equal(current.deviceName, "Simulator")
    assert.equal(current.autofocus, "driver_disabled")
    const photo = await fetch(imageUrl, opts)
    assert.equal(photo.headers.get("content-type"), "image/jpeg")
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), jpeg)

    // A legacy firmware does not advertise CameraWebServer-style settings.
    const controlsRequest = (value, name = "brightness") => fetch(controlUrl, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ name, value }),
    })
    assert.equal((await controlsRequest(1)).status, 409)
    // New firmware advertises current OV5640 registers and acknowledges each
    // control. The server must never report success until device ACK.
    client.send(JSON.stringify({
      type: "camera_settings", values: { brightness: 0, denoise: 3, ae_level: 0, night_mode: 0 },
    }))
    for (let i = 0; i < 30; i++) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.cameraAdjustments) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(current.cameraAdjustments.brightness, 0)
    assert.equal(current.cameraAdjustments.night_mode, 0)
    assert.equal((await controlsRequest(99)).status, 400)
    assert.equal((await controlsRequest(7, "gain_ceiling_x")).status, 400,
      "Invalid OV5640 gain ceiling must be rejected")
    assert.equal((await controlsRequest(1, "framesize")).status, 400)
    const adjustmentReceived = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Control command never reached ESP32")), 3000)
      const listener = bytes => {
        const message = JSON.parse(bytes.toString())
        if (message.type !== "camera_control") return
        clearTimeout(timer)
        client.off("message", listener)
        resolve(message)
      }
      client.on("message", listener)
    })
    const pendingAdjustment = controlsRequest(1)
    const commandControl = await adjustmentReceived
    assert.equal(commandControl.name, "brightness")
    assert.equal(commandControl.value, 1)
    assert.match(commandControl.requestId, /^[0-9a-f-]{36}$/i)
    assert.equal((await controlsRequest(0)).status, 409, "Only one adjustment in flight")
    client.send(JSON.stringify({
      type: "camera_control_ack", requestId: commandControl.requestId, ok: true,
    }))
    client.send(JSON.stringify({
      type: "camera_settings", values: { brightness: 1, denoise: 3, ae_level: 0, night_mode: 0 },
    }))
    assert.equal((await pendingAdjustment).status, 200)
    for (let i = 0; i < 30; i++) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.cameraAdjustments.brightness === 1) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(current.cameraAdjustments.brightness, 1)
    // CameraWebServer-style live view: same device connection, bounded JPEG
    // frames, a localhost-only MJPEG response, and stop on last viewer close.
    client.send(JSON.stringify({ type: "preview_status", supported: true, enabled: false }))
    for (let i = 0; i < 30; i++) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.previewSupported) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(current.previewSupported, true)
    const receivePreviewCommand = expected => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.off("message", listener)
        reject(Error("Camera preview command not received: " + expected))
      }, 3000)
      const listener = bytes => {
        const value = JSON.parse(bytes.toString())
        if (value.type !== expected) return
        clearTimeout(timer)
        client.off("message", listener)
        resolve(value)
      }
      client.on("message", listener)
    })
    const previewStart = receivePreviewCommand("preview_start")
    const liveController = new AbortController()
    const stream = await fetch(streamUrl, {
      ...opts, signal: liveController.signal,
    })
    assert.equal(stream.status, 200)
    assert.match(stream.headers.get("content-type"), /multipart\/x-mixed-replace; boundary=frame/)
    await previewStart
    client.send(JSON.stringify({ type: "preview_frame", size: jpeg.length }))
    client.send(jpeg)
    const reader = stream.body.getReader()
    const firstPart = await Promise.race([
      reader.read(),
      new Promise((_resolve, reject) => setTimeout(() => reject(Error("MJPEG did not receive frame")), 3000)),
    ])
    assert.equal(firstPart.done, false)
    assert.match(Buffer.from(firstPart.value).toString("binary"), /--frame\r\nContent-Type: image\/jpeg/)
    assert.equal(Buffer.from(firstPart.value).includes(jpeg), true)
    current = (await (await fetch(statusUrl, opts)).json()).value
    assert.equal(current.imageRevision, 1, "Live preview must not overwrite stored full-res still")
    assert.equal(current.previewRevision, 1)
    const previewStop = receivePreviewCommand("preview_stop")
    liveController.abort()
    await previewStop

    // A large JPEG arrives as multiple WebSocket messages from ESP32-S3.
    // The server must report progress and only publish the fully reassembled image.
    const nextCommand = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Second capture command not received")), 3000)
      const onMessage = bytes => {
        const value = JSON.parse(bytes.toString())
        if (value.type !== "capture") return
        clearTimeout(timer)
        client.off("message", onMessage)
        resolve(value)
      }
      client.on("message", onMessage)
    })
    const secondResponse = await fetch(captureUrl, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}",
    })
    assert.equal(secondResponse.status, 200)
    const secondId = (await secondResponse.json()).value.requestId
    assert.equal((await nextCommand).requestId, secondId)
    assert.equal((await (await fetch(statusUrl, opts)).json()).value.lastCaptureDiagnostic, "",
      "New capture must not show stale diagnostics from the previous image")
    const largeJpeg = Buffer.alloc(128 * 1024)
    largeJpeg[0] = 0xff
    largeJpeg[1] = 0xd8
    largeJpeg[largeJpeg.length - 2] = 0xff
    largeJpeg[largeJpeg.length - 1] = 0xd9
    client.send(JSON.stringify({
      type: "image", requestId: secondId, contentType: "image/jpeg", size: largeJpeg.length,
    }))
    const waitForAck = expected => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("No chunk ACK for " + expected)), 2000)
      const onMessage = bytes => {
        try {
          const value = JSON.parse(bytes.toString())
          if (value.type !== "image_chunk_ack" || value.requestId !== secondId ||
              value.received !== expected) return
          clearTimeout(timer)
          client.off("message", onMessage)
          resolve(value)
        } catch (cause) { clearTimeout(timer); client.off("message", onMessage); reject(cause) }
      }
      client.on("message", onMessage)
    })
    const firstAck = waitForAck(16 * 1024)
    client.send(largeJpeg.subarray(0, 16 * 1024))
    await firstAck
    for (let i = 0; i < 50; i++) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.imageTransferBytes === 16 * 1024) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(current.imageRevision, 1)
    assert.equal(current.imageTransferBytes, 16 * 1024)
    assert.equal(current.imageTransferTotal, largeJpeg.length)
    for (let offset = 16 * 1024; offset < largeJpeg.length; offset += 16 * 1024) {
      const last = offset + 16 * 1024 === largeJpeg.length
      const chunkAck = last ? null : waitForAck(offset + 16 * 1024)
      client.send(largeJpeg.subarray(offset, offset + 16 * 1024))
      if (chunkAck) await chunkAck
    }
    for (let i = 0; i < 50; i++) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.imageRevision === 2) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(current.imageRevision, 2)
    assert.equal(current.imageTransferBytes, 0)
    assert.equal(current.pendingRequestId, null)
    assert.deepEqual(Buffer.from(await (await fetch(imageUrl, opts)).arrayBuffer()), largeJpeg)

    // Fast protocol: the real ESP32 sends 8KB frames in 128KB batches.
    // Check the server does not ACK every frame and restores end-to-end
    // integrity, including the final partial batch.
    const thirdCommand = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Third capture command missing")), 3000)
      const listener = bytes => {
        const value = JSON.parse(bytes.toString())
        if (value.type !== "capture") return
        clearTimeout(timer)
        client.off("message", listener)
        resolve(value)
      }
      client.on("message", listener)
    })
    const thirdResponse = await fetch(captureUrl, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}",
    })
    assert.equal(thirdResponse.status, 200)
    const thirdId = (await thirdResponse.json()).value.requestId
    assert.equal((await thirdCommand).requestId, thirdId)
    const fastJpeg = Buffer.alloc(619789)
    fastJpeg[0] = 0xff
    fastJpeg[1] = 0xd8
    fastJpeg[fastJpeg.length - 2] = 0xff
    fastJpeg[fastJpeg.length - 1] = 0xd9
    client.send(JSON.stringify({
      type: "image", requestId: thirdId, contentType: "image/jpeg",
      ackBytes: 128 * 1024, size: fastJpeg.length,
    }))
    const receivedAcks = []
    const onThirdAck = bytes => {
      const value = JSON.parse(bytes.toString())
      if (value.requestId === thirdId && value.type === "image_chunk_ack")
        receivedAcks.push(value.received)
    }
    client.on("message", onThirdAck)
    try {
      for (let batchOffset = 0; batchOffset < fastJpeg.length; batchOffset += 128 * 1024) {
        const end = Math.min(fastJpeg.length, batchOffset + 128 * 1024)
        const nextAck = end === fastJpeg.length ? null : waitForFastAck(end)
        for (let offset = batchOffset; offset < end; offset += 8 * 1024)
          client.send(fastJpeg.subarray(offset, Math.min(end, offset + 8 * 1024)))
        if (nextAck) await nextAck
      }
      function waitForFastAck(expected) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { client.off("message", listener); reject(Error("Fast ACK missing: " + expected)) }, 3000)
          const listener = bytes => {
            const value = JSON.parse(bytes.toString())
            if (value.type !== "image_chunk_ack" || value.requestId !== thirdId) return
            if (value.received !== expected) {
              clearTimeout(timer)
              client.off("message", listener)
              reject(Error("Unexpected fast ACK offset: " + value.received))
              return
            }
            clearTimeout(timer)
            client.off("message", listener)
            resolve()
          }
          client.on("message", listener)
        })
      }
    } finally {
      client.off("message", onThirdAck)
    }
    for (let i = 0; i < 100; ++i) {
      current = (await (await fetch(statusUrl, opts)).json()).value
      if (current.imageRevision === 3) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(current.imageRevision, 3)
    assert.deepEqual(receivedAcks, [128 * 1024, 256 * 1024, 384 * 1024, 512 * 1024])
    assert.equal(current.imageBytes, fastJpeg.length)
    assert.deepEqual(Buffer.from(await (await fetch(imageUrl, opts)).arrayBuffer()), fastJpeg)

    assert.deepEqual(await plugin.invoke({ api: 4, input: { instanceId: "test" } }), { closed: true })
    assert.equal((await fetch(statusUrl, opts)).status, 404)
  } finally {
    client?.terminate()
    await plugin.invoke({ api: 5 })
    if (originalAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = originalAppData
    if (originalPort === undefined) delete process.env.HH_CAMERA_PORT
    else process.env.HH_CAMERA_PORT = originalPort
    await rm(folder, { recursive: true, force: true })
  }
})
