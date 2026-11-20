import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import test from "node:test"

const require = createRequire(import.meta.url)
const { Window } = require("../../open-file/node_modules/happy-dom")
const root = fileURLToPath(new URL("../", import.meta.url))
const until = async (condition, label) => {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw Error(label)
}

test("mounted Camera panel sends capture and displays returned image", async () => {
  const window = new Window({
    url: "http://127.0.0.1:39451",
    settings: { enableJavaScriptEvaluation: true },
  })
  let dispose
  try {
    window.document.body.innerHTML = '<main id="outlet"></main>'
    const contributions = []
    window.hostViewRegistry = { register: value => contributions.push(value) }
    let captureCount = 0
    let controlCount = 0
    const cameraAdjustments = { brightness: 0, denoise: 3, aec: 1, agc: 1,
      night_mode: 0, gain_ceiling_x: 32 }
    let imageRevision = 0
    const responses = []
    const json = value => new window.Response(JSON.stringify({ value, error: null }), { status: 200 })
    window.URL.createObjectURL = () => "blob:camera-test"
    window.URL.revokeObjectURL = () => {}
    window.fetch = async (url, options = {}) => {
      const requestUrl = new URL(url)
      responses.push({ pathname: requestUrl.pathname, method: options.method })
      if (requestUrl.pathname.endsWith("/status")) {
        return json({
          connected: true, deviceName: "ESP32 Simulator", autofocus: "active",
          pendingRequestId: null, imageRevision,
          receivedAt: imageRevision ? "2026-11-13T13:00:00Z" : null,
          imageBytes: imageRevision ? 8 : 0, lastError: "",
          cameraAdjustments: { ...cameraAdjustments }, controlBusy: false,
          previewSupported: true, previewEnabled: true, previewRevision: 3,
          deviceUrl: "ws://127.0.0.1:18765/device",
          lanUrls: ["ws://192.168.1.204:18766/device"], devicePort: 18766,
        })
      }
      if (requestUrl.pathname.endsWith("/capture")) {
        assert.equal(options.method, "POST")
        captureCount++
        imageRevision = 1
        return json({ requestId: "test-1" })
      }
      if (requestUrl.pathname.endsWith("/control")) {
        assert.equal(options.method, "POST")
        const { name, value } = JSON.parse(options.body)
        assert.equal(name, "brightness")
        assert.equal(value, 1)
        cameraAdjustments[name] = value
        controlCount++
        return json({ name, value })
      }
      if (requestUrl.pathname.endsWith("/image")) {
        return new window.Response(new Uint8Array([255, 216, 255, 224, 0, 1, 255, 217]), {
          status: 200, headers: { "Content-Type": "image/jpeg" },
        })
      }
      throw Error("Unexpected request: " + requestUrl.pathname)
    }
    window.eval(await readFile(new URL("../dist/embedded.js", import.meta.url), "utf8"))
    assert.equal(contributions.length, 1)
    assert.equal(contributions[0].extensionId, "camera")
    dispose = contributions[0].mount({
      runtimeId: "outlet", assetBase: "http://127.0.0.1:18765/secret/panel.html",
    })
    const button = window.document.querySelector(".cam-capture")
    const picture = window.document.querySelector(".cam-photo")
    const live = window.document.querySelector(".cam-live")
    const liveToggle = window.document.querySelector(".cam-live-toggle")
    await until(() => !button.disabled, "Capture button never enabled after status")
    assert.match(window.document.querySelector(".cam-online").textContent, /Simulator/)
    assert.match(window.document.querySelector(".cam-message").textContent,
      /Autofocus: đã khởi tạo AUTO/)
    assert.equal(live.hidden, false, "A connected Camera panel should show live MJPEG by default")
    assert.match(live.src, /\/secret\/stream$/)
    assert.equal(picture.hidden, true)
    button.click()
    await until(() => captureCount === 1, "Capture button did not issue a POST")
    await until(() => !picture.hidden, "Preview never received JPEG")
    assert.equal(picture.src, "blob:camera-test")
    assert.equal(live.hidden, true, "Still photo takes priority after a full-res capture")
    assert.equal(liveToggle.hidden, false)
    liveToggle.click()
    assert.equal(live.hidden, false)
    assert.equal(picture.hidden, true)
    assert.match(live.src, /\/secret\/stream$/)
    liveToggle.click()
    assert.equal(live.hidden, true)
    assert.equal(picture.hidden, false)
    assert.equal(window.document.querySelector(".cam-download").disabled, false)
    assert.equal(responses.some(item => item.pathname.endsWith("/image")), true)
    assert.equal(window.document.querySelector("#cam-endpoint").value, "ws://192.168.1.204:18766/device")
    // CameraWebServer controls are available in the existing Harness panel.
    const brightness = window.document.querySelector('input[aria-label="Độ sáng"]')
    await until(() => !brightness.disabled, "OV5640 brightness control was not enabled")
    brightness.value = "1"
    brightness.dispatchEvent(new window.Event("change", { bubbles: true }))
    await until(() => controlCount === 1, "Camera control POST was not issued")
    assert.equal(cameraAdjustments.brightness, 1)
    assert.equal(window.document.querySelector(
      'input[aria-label="Giới hạn gain tự động (×)"]').value, "32")
    await until(() =>
      /Đã áp dụng/.test(window.document.querySelector(".cam-tuning-status").textContent),
    "Camera control did not confirm successful device ACK")
  } finally {
    dispose?.()
    await window.happyDOM.cancelAsync()
    window.close()
  }
})
