type CameraStatus = {
  connected: boolean
  deviceName: string
  cameraReady: boolean | null
  cameraError: string
  autofocus?: "active" | "init_failed" | "driver_disabled" | "unsupported_sensor" | "not_initialized" | null
  pendingRequestId: string | null
  imageTransferBytes?: number
  imageTransferTotal?: number
  imageRevision: number
  receivedAt: string | null
  imageBytes: number
  lastError: string
  lastCaptureDiagnostic?: string
  cameraAdjustments?: Record<string, number> | null
  controlBusy?: boolean
  previewSupported?: boolean
  previewEnabled?: boolean
  previewRevision?: number
  deviceUrl: string
  lanUrls: string[]
  devicePort: number
}
type ApiEnvelope<T> = { value: T; error: unknown }
const CAMERA_CONTROLS = [
  { name: "brightness", label: "Độ sáng", min: -2, max: 2 },
  { name: "contrast", label: "Tương phản", min: -2, max: 2 },
  { name: "saturation", label: "Bão hòa màu", min: -2, max: 2 },
  { name: "sharpness", label: "Độ nét xử lý", min: -2, max: 2 },
  { name: "denoise", label: "Giảm nhiễu", min: 0, max: 8 },
  { name: "ae_level", label: "Bù phơi sáng", min: -2, max: 2 },
  { name: "aec2", label: "AEC2", min: 0, max: 1 },
  { name: "awb", label: "Cân bằng trắng tự động", min: 0, max: 1 },
  { name: "aec", label: "Phơi sáng tự động", min: 0, max: 1 },
  { name: "agc", label: "Gain tự động", min: 0, max: 1 },
  { name: "aec_value", label: "Phơi sáng tay (AEC tắt)", min: 0, max: 1200 },
  { name: "agc_gain", label: "Gain tay (AGC tắt)", min: 0, max: 30 },
  { name: "night_mode", label: "Night mode (thử nghiệm)", min: 0, max: 1 },
  { name: "gain_ceiling_x", label: "Giới hạn gain tự động (×)", min: 8, max: 63 },
] as const
type MountContext = { runtimeId: string; assetBase: string }
type Contribution = {
  extensionId: string
  viewIds: string[]
  switchLifecycle: "dispose"
  mount(context: MountContext): () => void
}
declare global {
  interface Window {
    hostViewRegistry: { register(value: Contribution): void }
  }
}

function describeError(cause: unknown): string {
  if (typeof cause === "string") return cause
  if (typeof cause === "object" && cause !== null && "message" in cause &&
    typeof cause.message === "string") return cause.message
  return "Không thể kết nối máy chủ Camera"
}

const contribution: Contribution = {
  extensionId: "camera",
  viewIds: ["camera.controls", "camera.preview", "camera.device"],
  switchLifecycle: "dispose",
  mount({ runtimeId, assetBase }) {
    const outlet = document.getElementById(runtimeId)
    if (!outlet || !assetBase) throw Error("Camera host outlet or asset origin is missing")
    const root = document.createElement("section")
    root.className = "hh-camera"
    root.innerHTML = [
      '<header class="cam-header" data-view-id="camera.controls">',
      '  <div class="cam-title"><div class="cam-mark" aria-hidden="true">◎</div>',
      '    <div><h2>Camera</h2><p>ESP32-S3 · Điều khiển từ máy tính</p></div></div>',
      '  <div class="cam-connection" role="status" aria-live="polite"><span class="cam-dot"></span><span class="cam-online">Đang kết nối…</span></div>',
      '</header>',
      '<div class="cam-content">',
      '  <div class="cam-preview" data-view-id="camera.preview">',
      '    <div class="cam-blank"><div class="cam-placeholder" aria-hidden="true">◎</div>',
      '      <strong>Chưa có hình ảnh</strong><span>Kết nối ESP32-S3 để xem trực tiếp</span></div>',
      '    <img class="cam-live" alt="Hình ảnh trực tiếp từ ESP32-S3" hidden />',
      '    <img class="cam-photo" alt="Ảnh JPEG do ESP32-S3 chụp" hidden />',
      '    <div class="cam-photo-meta" hidden></div>',
      '  </div>',
      '  <div class="cam-actions">',
      '    <button class="cam-capture" type="button" disabled><span class="cam-shutter"></span><span>Chụp ảnh</span></button>',
      '    <button class="cam-live-toggle" type="button" hidden>Xem trực tiếp</button>',
      '    <button class="cam-download" type="button" disabled>Tải ảnh JPG</button>',
      '  </div>',
      '  <p class="cam-message" role="status" aria-live="polite">Đang tìm camera…</p>',
      '  <details class="cam-tuning"><summary>Điều chỉnh camera OV5640</summary>',
      '    <p class="cam-tuning-help">Chỉnh trực tiếp từ web như CameraWebServer. Áp dụng khi nhả thanh trượt, rồi nhấn Chụp ảnh để so sánh. Không đổi độ phân giải 5 MP và JPEG quality 8.</p>',
      '    <div class="cam-tuning-grid"></div>',
      '    <p class="cam-tuning-status" role="status">Đang chờ kết nối cảm biến...</p>',
      '  </details>',
      '  <section class="cam-setup" data-view-id="camera.device">',
      '    <div class="cam-setup-heading"><strong>Địa chỉ máy tính</strong><span>Wi-Fi nội bộ</span></div>',
      '    <p>ESP32 và máy tính cùng Wi-Fi. Nhập tên/mật khẩu Wi-Fi vào ba dòng đầu sketch, nạp một lần là xong.</p>',
      '    <label for="cam-endpoint">Địa chỉ WebSocket của máy tính</label>',
      '    <div class="cam-field"><input id="cam-endpoint" readonly value="Đang tải…" aria-label="Địa chỉ WebSocket" />',
      '      <button class="cam-copy-endpoint" type="button">Sao chép</button></div>',
      '    <p class="cam-note">Chỉ sử dụng trong mạng LAN riêng. Nếu Windows Firewall chặn, cho phép TCP cổng 18766 trên mạng Private. Không mở cổng này ra Internet.</p>',
      '  </section>',
      '</div>',
    ].join("")
    outlet.append(root)

    const el = <T extends HTMLElement>(selector: string): T => {
      const node = root.querySelector<T>(selector)
      if (!node) throw Error("Camera UI is incomplete: " + selector)
      return node
    }
    const capture = el<HTMLButtonElement>(".cam-capture")
    const liveToggle = el<HTMLButtonElement>(".cam-live-toggle")
    const download = el<HTMLButtonElement>(".cam-download")
    const statusLabel = el<HTMLSpanElement>(".cam-online")
    const dot = el<HTMLSpanElement>(".cam-dot")
    const message = el<HTMLParagraphElement>(".cam-message")
    const photo = el<HTMLImageElement>(".cam-photo")
    const live = el<HTMLImageElement>(".cam-live")
    const blank = el<HTMLDivElement>(".cam-blank")
    const photoMeta = el<HTMLDivElement>(".cam-photo-meta")
    const endpoint = el<HTMLInputElement>("#cam-endpoint")
    const tuningGrid = el<HTMLDivElement>(".cam-tuning-grid")
    const tuningStatus = el<HTMLParagraphElement>(".cam-tuning-status")
    const controller = new AbortController()
    let disposed = false
    let imageUrl: string | null = null
    let imageRevision = 0
    let showingLive = true
    let liveStreamActive = false
    let checking = false
    let sending = false
    let tuningBusy = false
    const adjustmentInputs = new Map<string, { input: HTMLInputElement; output: HTMLOutputElement }>()
    let latest: CameraStatus | null = null

    for (const control of CAMERA_CONTROLS) {
      const label = document.createElement("label")
      label.className = "cam-tuning-control"
      const heading = document.createElement("span")
      heading.textContent = control.label
      const valueDisplay = document.createElement("output")
      valueDisplay.textContent = "—"
      const input = document.createElement("input")
      input.type = "range"
      input.min = String(control.min)
      input.max = String(control.max)
      input.step = "1"
      input.value = String(control.min)
      input.disabled = true
      input.setAttribute("aria-label", control.label)
      input.addEventListener("input", () => { valueDisplay.textContent = input.value })
      input.addEventListener("change", () => { void updateCameraControl(control.name, Number(input.value)) })
      const top = document.createElement("span")
      top.className = "cam-tuning-label"
      top.append(heading, valueDisplay)
      label.append(top, input)
      tuningGrid.append(label)
      adjustmentInputs.set(control.name, { input, output: valueDisplay })
    }

    async function call<T>(name: string, method = "GET"): Promise<T> {
      const response = await fetch(new URL(name, assetBase), {
        method, headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
        body: method === "POST" ? "{}" : undefined,
        cache: "no-store", signal: controller.signal,
      })
      const body: ApiEnvelope<T> = await response.json()
      if (!response.ok || body.error !== null) throw body.error || Error("HTTP " + response.status)
      return body.value
    }
    async function updateCameraControl(name: string, value: number): Promise<void> {
      if (disposed || tuningBusy || !latest?.cameraAdjustments || !latest.connected ||
        latest.pendingRequestId || latest.controlBusy) return
      tuningBusy = true
      tuningStatus.textContent = "Đang áp dụng " + name + "=" + value + "..."
      try {
        const response = await fetch(new URL("control", assetBase), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, value }), cache: "no-store", signal: controller.signal,
        })
        const body: ApiEnvelope<{ name: string; value: number }> = await response.json()
        if (!response.ok || body.error !== null) throw body.error || Error("HTTP " + response.status)
        tuningStatus.textContent = "Đã áp dụng " + name + "=" + value + ". Chụp lại để so sánh."
      } catch (cause) {
        if (!disposed && !controller.signal.aborted)
          tuningStatus.textContent = "Không chỉnh được camera: " + describeError(cause)
      } finally {
        tuningBusy = false
        void refresh()
      }
    }
    function renderPreviewMode(): void {
      const liveAvailable = !!latest?.connected && latest.previewSupported === true &&
        latest.cameraReady !== false
      const liveVisible = showingLive && liveAvailable
      if (liveVisible && !liveStreamActive) {
        // A single long-lived MJPEG request; no polling, blob accumulation
        // or new WebSocket connections from the renderer.
        live.src = new URL("stream", assetBase).href
        liveStreamActive = true
      } else if (!liveVisible && liveStreamActive) {
        // Browser closes the stream. Host tells ESP32 to stop preview when
        // the last viewer disconnects, freeing camera/PSRAM resources.
        live.removeAttribute("src")
        liveStreamActive = false
      }
      const stillVisible = !liveVisible && imageRevision > 0
      live.hidden = !liveVisible
      photo.hidden = !stillVisible
      photoMeta.hidden = !stillVisible
      blank.hidden = liveVisible || stillVisible
      liveToggle.hidden = !liveAvailable || imageRevision === 0
      liveToggle.textContent = liveVisible ? "Ảnh đã chụp" : "Xem trực tiếp"
    }
    async function updateImage(next: CameraStatus): Promise<void> {
      if (!next.imageRevision || next.imageRevision === imageRevision) return
      const response = await fetch(new URL("image?v=" + next.imageRevision, assetBase), {
        cache: "no-store", signal: controller.signal,
      })
      if (!response.ok) throw Error("Không tải được ảnh: HTTP " + response.status)
      const blob = await response.blob()
      if (blob.type !== "image/jpeg" || !blob.size) throw Error("Ảnh trả về không phải JPEG")
      if (disposed) return
      const url = URL.createObjectURL(blob)
      const previous = imageUrl
      imageUrl = url
      imageRevision = next.imageRevision
      photo.src = url
      showingLive = false
      renderPreviewMode()
      const time = next.receivedAt ? new Date(next.receivedAt).toLocaleString("vi-VN") : ""
      photoMeta.textContent = time + " · " + (blob.size / 1024).toFixed(1) + " KB"
      download.disabled = false
      if (previous) URL.revokeObjectURL(previous)
    }
    async function refresh(): Promise<void> {
      if (disposed || checking) return
      checking = true
      try {
        const next = await call<CameraStatus>("status")
        if (disposed) return
        latest = next
        renderPreviewMode()
        const values = next.cameraAdjustments
        for (const control of CAMERA_CONTROLS) {
          const field = adjustmentInputs.get(control.name)!
          const current = values?.[control.name]
          const hasValue = Number.isInteger(current)
          const manualDisabled = (control.name === "aec_value" && values?.aec === 1) ||
            (control.name === "agc_gain" && values?.agc === 1)
          field.input.disabled = !hasValue || !next.connected || next.cameraReady === false ||
            !!next.pendingRequestId || !!next.controlBusy || tuningBusy || manualDisabled
          if (hasValue && !tuningBusy && document.activeElement !== field.input) {
            field.input.value = String(current)
            field.output.textContent = String(current)
          }
        }
        if (!values && !tuningBusy)
          tuningStatus.textContent = next.connected ?
            "Firmware hiện tại chưa có điều khiển web; cần nạp firmware mới." :
            "Đang chờ kết nối camera..."
        endpoint.value = next.lanUrls?.[0] || "Không thấy địa chỉ Wi-Fi; kiểm tra mạng máy tính"
        statusLabel.textContent = next.connected ? (next.deviceName || "ESP32-S3") + " đã kết nối" : "Chưa kết nối"
        dot.classList.toggle("connected", next.connected)
        capture.disabled = !next.connected || next.cameraReady === false ||
          !!next.pendingRequestId || !!next.controlBusy || sending || tuningBusy
        capture.classList.toggle("is-busy", !!next.pendingRequestId || sending)
        capture.querySelector("span:last-child")!.textContent =
          next.pendingRequestId || sending ? "Đang chụp…" : "Chụp ảnh"
        if (next.lastError) {
          message.textContent = next.lastError + (next.lastCaptureDiagnostic &&
            !next.lastError.includes(next.lastCaptureDiagnostic) ?
            " | " + next.lastCaptureDiagnostic : "")
          message.classList.add("cam-error")
        } else if (next.connected && next.cameraReady === false) {
          message.textContent = "ESP32 đã kết nối nhưng camera chưa khởi tạo" +
            (next.cameraError ? ": " + next.cameraError : "") +
            ". Kiểm tra cáp camera và sơ đồ GPIO."
          message.classList.add("cam-error")
        } else {
          message.classList.remove("cam-error")
          if (next.pendingRequestId && next.imageTransferTotal) {
            const received = next.imageTransferBytes ?? 0
            const total = next.imageTransferTotal
            message.textContent = "Đang nhận JPEG: " + (received / 1024).toFixed(0) +
              "/" + (total / 1024).toFixed(0) + " KB (" +
              Math.floor(100 * received / total) + "%)"
          } else {
            message.textContent = next.pendingRequestId ? "ESP32 đang chụp ảnh…" :
              next.connected ? "Camera sẵn sàng nhận lệnh chụp." :
              "ESP32 chưa kết nối. Kiểm tra Wi-Fi, IP máy tính và cổng 18766."
          }
          if (next.lastCaptureDiagnostic)
            message.textContent += " | " + next.lastCaptureDiagnostic
          if (next.connected && next.cameraReady !== false && next.autofocus) {
            const af = {
              active: "Autofocus: đã khởi tạo AUTO",
              init_failed: "Autofocus: khởi tạo thất bại",
              driver_disabled: "Autofocus: chưa được biên dịch vào driver",
              unsupported_sensor: "Autofocus: cảm biến/driver không hỗ trợ",
              not_initialized: "Autofocus: chưa khởi tạo",
            }[next.autofocus]
            message.textContent += " | " + af
          }
        }
        await updateImage(next)
      } catch (cause) {
        if (!disposed && !controller.signal.aborted) {
          statusLabel.textContent = "Không thể kết nối server"
          dot.classList.remove("connected")
          capture.disabled = true
          message.textContent = describeError(cause)
          message.classList.add("cam-error")
        }
      } finally { checking = false }
    }
    const onCapture = async (): Promise<void> => {
      if (!latest?.connected || latest.cameraReady === false || sending || latest.pendingRequestId || disposed) return
      sending = true
      capture.disabled = true
      message.classList.remove("cam-error")
      message.textContent = "Đã gửi yêu cầu chụp tới ESP32…"
      try {
        await call<{ requestId: string }>("capture", "POST")
      } catch (cause) {
        if (!disposed) {
          message.textContent = describeError(cause)
          message.classList.add("cam-error")
        }
      } finally {
        sending = false
        void refresh()
      }
    }
    const onDownload = () => {
      if (!imageUrl) return
      const anchor = document.createElement("a")
      anchor.href = imageUrl
      anchor.download = "esp32-camera-" + new Date().toISOString().replace(/[:.]/g, "-") + ".jpg"
      anchor.click()
    }
    const onLiveToggle = () => {
      if (!latest?.previewSupported || !latest.connected || !imageRevision) return
      showingLive = !showingLive
      renderPreviewMode()
    }
    const copy = async (value: string) => {
      try {
        await navigator.clipboard.writeText(value)
        message.textContent = "Đã sao chép."
        message.classList.remove("cam-error")
      } catch {
        message.textContent = "Không thể sao chép tự động. Hãy chọn và sao chép nội dung ô."
        message.classList.add("cam-error")
      }
    }
    capture.addEventListener("click", onCapture)
    liveToggle.addEventListener("click", onLiveToggle)
    download.addEventListener("click", onDownload)
    el<HTMLButtonElement>(".cam-copy-endpoint").onclick = () => void copy(endpoint.value)
    void refresh()
    const poll = window.setInterval(() => void refresh(), 750)
    return () => {
      disposed = true
      clearInterval(poll)
      controller.abort()
      if (liveStreamActive) live.removeAttribute("src")
      if (imageUrl) URL.revokeObjectURL(imageUrl)
      capture.removeEventListener("click", onCapture)
      liveToggle.removeEventListener("click", onLiveToggle)
      download.removeEventListener("click", onDownload)
      root.remove()
    }
  },
}
if (document.body?.hasAttribute("data-hh-direct")) {
  const dispose = contribution.mount({runtimeId:"hh-extension-view",assetBase:new URL("./",location.href).href});
  window.addEventListener("pagehide",dispose,{once:true});
} else window.hostViewRegistry?.register(contribution)
