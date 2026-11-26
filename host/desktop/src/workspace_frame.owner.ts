/** Host owns physical workspace panels and resize boundary. The installed
 * Chat Workspace receives slot IDs and can render content only into them.
 * Borders, corner geometry, width allocation and DOM lifetime stay here. */
export const WORKSPACE_FRAME_SLOTS = {
  rail: "hh-host-workspace-rail",
  navigation: "hh-host-workspace-navigation",
  chat: "hh-host-workspace-chat",
  application: "hh-host-workspace-application-content",
  applicationNavigation: "hh-host-workspace-app-navigation",
  applicationMain: "hh-host-workspace-app-main",
  applicationOverlay: "hh-host-workspace-app-overlay",
} as const

export type WorkspaceFrameState = {
  view: "home" | "mcp" | "personalization"
  navigationOpen: boolean
}

const UPDATE_MARKUP = `      <button id="hh-host-update-button" type="button" title="Kiểm tra cập nhật Harness"
        aria-label="Kiểm tra cập nhật Harness">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v13m-5-5 5 5 5-5M5 21h14"/></svg>
      </button>
      <section id="hh-host-update-popup" role="dialog" aria-modal="true" aria-label="Cập nhật Harness" hidden>
        <div class="hh-host-update-card">
          <div class="hh-host-update-title"><span>Cập nhật Harness</span>
            <button id="hh-host-update-close" type="button" aria-label="Đóng cập nhật">×</button></div>
          <p id="hh-host-update-version"></p><p id="hh-host-update-message" role="status" aria-live="polite"></p>
          <div id="hh-host-update-progress" class="hh-host-update-progress" hidden>
            <div id="hh-host-update-progress-track" class="hh-host-update-progress-track"
              role="progressbar" aria-label="Tiến độ cập nhật" aria-valuemin="0" aria-valuemax="100">
              <div id="hh-host-update-progress-fill" class="hh-host-update-progress-fill"></div>
            </div>
            <span id="hh-host-update-progress-label" class="hh-host-update-progress-label"></span>
          </div>
          <details id="hh-host-update-error-details" hidden>
            <summary id="hh-host-update-error-summary">Chi tiết lỗi (HHError)</summary>
            <pre id="hh-host-update-error-json"></pre>
            <button id="hh-host-update-error-copy" type="button">Sao chép JSON lỗi</button>
          </details>
          <button id="hh-host-update-action" type="button">Kiểm tra cập nhật</button>
        </div>
      </section>
`

export function installWorkspaceUpdateControls(outlet: HTMLElement) {
  outlet.insertAdjacentHTML("beforeend", UPDATE_MARKUP)
}

export function installWorkspaceFrameOwner(outlet: HTMLElement) {
  const existingUpdate = document.getElementById("hh-host-update-button")
  outlet.innerHTML = `
    <div id="hh-host-workspace-frame" class="hh-ui hh-host-workspace-frame"
      data-navigation-open="true" data-application-view="home">
      <nav id="${WORKSPACE_FRAME_SLOTS.rail}" class="hh-app-rail" aria-label="Điều hướng ứng dụng"></nav>
      ${existingUpdate ? "" : UPDATE_MARKUP}
      <div id="${WORKSPACE_FRAME_SLOTS.navigation}" class="left-panel-host"></div>
      <div id="hh-host-workspace-navigation-split" class="hh-host-navigation-split" role="separator"
        aria-label="Thay đổi độ rộng thanh điều hướng" aria-orientation="vertical" tabindex="0">
        <span class="hh-host-navigation-split-line" aria-hidden="true"></span>
      </div>
      <div id="${WORKSPACE_FRAME_SLOTS.chat}" class="hh-chat-pane"></div>
      <div id="hh-host-workspace-application" class="hh-application-view" hidden>
        <section id="hh-host-workspace-app-shell" class="hh-host-app-shell">
          <aside id="${WORKSPACE_FRAME_SLOTS.applicationNavigation}"></aside>
          <main id="${WORKSPACE_FRAME_SLOTS.applicationMain}"></main>
          <div id="${WORKSPACE_FRAME_SLOTS.applicationOverlay}"></div>
        </section>
        <div id="${WORKSPACE_FRAME_SLOTS.application}"></div>
      </div>
    </div>
    <div id="hh-host-workspace-content"></div>`
  const frame = outlet.querySelector<HTMLElement>("#hh-host-workspace-frame")!
  const navigation = outlet.querySelector<HTMLElement>("#" + WORKSPACE_FRAME_SLOTS.navigation)!
  const chat = outlet.querySelector<HTMLElement>("#" + WORKSPACE_FRAME_SLOTS.chat)!
  const application = outlet.querySelector<HTMLElement>("#hh-host-workspace-application")!
  const appShell = outlet.querySelector<HTMLElement>("#hh-host-workspace-app-shell")!
  const handle = outlet.querySelector<HTMLElement>("#hh-host-workspace-navigation-split")!
  const railWidth = () => outlet.querySelector<HTMLElement>("#" + WORKSPACE_FRAME_SLOTS.rail)!.offsetWidth
  const key = "hh.ui.navigation.width"
  let preference = 280, width = 280
  try {
    const saved = Number(localStorage.getItem(key))
    if (Number.isFinite(saved) && saved > 0) preference = saved
  } catch { /* Persistent width is optional. */ }
  const maximum = () => Math.max(180, Math.min(520, frame.clientWidth - railWidth() - 326))
  const clamp = (value: number) => Math.max(180, Math.min(maximum(), Math.round(value)))
  const allocate = () => {
    width = clamp(preference)
    frame.style.setProperty("--hh-navigation-width", `${width}px`)
    handle.setAttribute("aria-valuemin", "180")
    handle.setAttribute("aria-valuemax", String(maximum()))
    handle.setAttribute("aria-valuenow", String(width))
  }
  let active: { id: number; offset: number } | null = null
  let pending: number | null = null, animation = 0
  const flush = () => {
    cancelAnimationFrame(animation); animation = 0
    if (!active || pending === null) return
    preference = clamp(pending - frame.getBoundingClientRect().left - railWidth() - active.offset)
    pending = null; allocate()
  }
  const persist = () => {
    try { localStorage.setItem(key, String(preference)) } catch { /* Optional */ }
  }
  const down = (event: PointerEvent) => {
    if (event.button !== 0 || active) return
    frame.dataset.navigationResizing = "true"
    active = { id: event.pointerId, offset: event.clientX - frame.getBoundingClientRect().left
      - railWidth() - navigation.getBoundingClientRect().width }
    handle.setPointerCapture(event.pointerId); event.preventDefault()
  }
  const move = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    pending = event.clientX
    if (!animation) animation = requestAnimationFrame(flush)
  }
  const end = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    flush(); active = null
    delete frame.dataset.navigationResizing
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
    persist()
  }
  const keyboard = (event: KeyboardEvent) => {
    const next = event.key === "ArrowLeft" ? width - 16 : event.key === "ArrowRight" ? width + 16
      : event.key === "Home" ? 180 : event.key === "End" ? maximum() : null
    if (next === null) return
    event.preventDefault(); preference = clamp(next); allocate(); persist()
  }
  handle.addEventListener("pointerdown", down)
  handle.addEventListener("pointermove", move)
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
    handle.addEventListener(name, end as EventListener)
  handle.addEventListener("keydown", keyboard)
  const resize = new ResizeObserver(allocate)
  resize.observe(frame)
  allocate()
  const setState = ({ view, navigationOpen }: WorkspaceFrameState) => {
    if (!["home", "mcp", "personalization"].includes(view) || typeof navigationOpen !== "boolean")
      throw new Error("Invalid Host workspace frame state")
    frame.dataset.navigationOpen = String(navigationOpen)
    frame.dataset.applicationView = view
    navigation.inert = !navigationOpen || view !== "home"
    navigation.setAttribute("aria-hidden", String(!navigationOpen || view !== "home"))
    chat.inert = view !== "home"
    chat.setAttribute("aria-hidden", String(view !== "home"))
    application.hidden = view === "home"
    appShell.className = "hh-host-app-shell " +
      (view === "mcp" ? "hh-mcp-workspace" : view === "personalization" ? "hh-personalization" : "")
  }
  let open = true
  try { open = localStorage.getItem("hh.ui.navigation.open") !== "false" } catch { /* optional */ }
  setState({ view: "home", navigationOpen: open })
  return {
    setState,
    dispose() {
      cancelAnimationFrame(animation)
      if (active && handle.hasPointerCapture(active.id)) handle.releasePointerCapture(active.id)
      resize.disconnect()
      handle.removeEventListener("pointerdown", down)
      handle.removeEventListener("pointermove", move)
      for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
        handle.removeEventListener(name, end as EventListener)
      handle.removeEventListener("keydown", keyboard)
    },
  }
}
