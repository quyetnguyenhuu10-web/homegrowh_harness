import { installWorkspaceFrameOwner, WORKSPACE_FRAME_SLOTS } from "./workspace_frame.owner.js"
import { measuredNativeFrame } from "./chat_surface_webview.owner.js"
import { installApplicationRail, type ApplicationView } from "./application_rail.owner.js"

type Rect = { x: number; y: number; width: number; height: number }
/** Host owns application selection and native document geometry. */
export function installDesktopApplicationLayout(input: {
  outlet: HTMLElement; topbar: HTMLElement
  geometry: (rect: { navigation: Rect; chat: Rect; home: Rect; mcp: Rect; personalization: Rect; active: ApplicationView }) => Promise<void>
  control: (visible?: boolean) => Promise<{ revision: number; visible: boolean }>
  visit: (view: ApplicationView) => void
  subscribeLocale: (receive: (locale: "vi" | "en") => void) => () => void
  onReady: (receive: (ready: boolean) => void) => () => void
  report: (cause: unknown) => void
}) {
  const owner = installWorkspaceFrameOwner(input.outlet)
  const frame = input.outlet.querySelector<HTMLElement>("#hh-host-workspace-frame")!
  const chatPane = input.outlet.querySelector<HTMLElement>("#" + WORKSPACE_FRAME_SLOTS.chat)!
  const navPane = input.outlet.querySelector<HTMLElement>("#" + WORKSPACE_FRAME_SLOTS.navigation)!
  const rail = input.outlet.querySelector<HTMLElement>("#" + WORKSPACE_FRAME_SLOTS.rail)!
  const application = frame.querySelector<HTMLElement>("#hh-host-workspace-application")!
  const titleOutlet = document.createElement("div")
  titleOutlet.id = "hh-desktop-home-view"
  titleOutlet.setAttribute("aria-hidden", "true")
  chatPane.append(titleOutlet)
  const appOutlet = document.createElement("div")
  appOutlet.id = "hh-desktop-application-view"
  application.append(appOutlet)
  const updateButton = document.getElementById("hh-host-update-button")
  if (updateButton) rail.append(updateButton)
  const navigation = document.createElement("div")
  navigation.id = "hh-workspace-navigation-view"
  navigation.setAttribute("aria-hidden", "true")
  const guest = document.createElement("div")
  guest.id = "hh-workspace-frontend-view"
  guest.setAttribute("aria-hidden", "true")
  frame.append(navigation)
  chatPane.append(guest)
  let activeView: ApplicationView = "home"
  const railOwner = installApplicationRail(rail, view => {
    if (view === activeView) return
    setView(view); input.visit(view)
  })
  const stopLocale = input.subscribeLocale(value => railOwner.locale(value))
  railOwner.ready(true)
  const button = document.createElement("button")
  button.type = "button"
  button.id = "hh-host-navigation-toggle"
  button.disabled = true
  button.setAttribute("aria-label", "Ẩn/hiện điều hướng hội thoại")
  button.className = "hh-titlebar-navigation-toggle"
  button.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="hh-nav-toggle-fill" d="M5 3h4v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" fill="currentColor" stroke="none"/><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/></svg>'
  let state: { revision: number; visible: boolean } | undefined
  let disposed = false, busy = false, ready = false
  const commit = (receipt: { revision: number; visible: boolean }) => {
    if (disposed) return
    if (state && receipt.revision < state.revision) return
    state = receipt
    owner.setState({ view: activeView, navigationOpen: receipt.visible && activeView === "home" })
    const label = receipt.visible ? "Ẩn thanh điều hướng hội thoại" : "Hiện thanh điều hướng hội thoại"
    button.setAttribute("aria-pressed", String(receipt.visible))
    button.setAttribute("aria-expanded", String(receipt.visible))
    button.setAttribute("aria-label", label)
    button.title = label
  }
  const update = async (visible?: boolean) => {
    if (disposed || busy || !ready || activeView !== "home") return
    busy = true; button.disabled = true
    try { commit(await input.control(visible)) }
    catch (cause) { if (!disposed) input.report(cause) }
    finally { busy = false; if (!disposed) button.disabled = !ready || activeView !== "home" }
  }
  const click = () => { void update(state ? !state.visible : undefined) }
  button.addEventListener("click", click)
  const stop = input.onReady(value => {
    ready = value
    button.disabled = !value || busy || activeView !== "home"
    if (value && activeView === "home") void update()
  })
  input.outlet.dataset.desktopApplications = "true"
  input.topbar.append(button)
  let previous = ""
  const geometry = () => {
    if (disposed) return
    const rect = (element: HTMLElement) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      return { x, y, width, height }
    }
    // Use the exact original native chat frame measurement, including its
    // physical pixel reserve at fractional Windows DPI and adjacent dock.
    const zero = { x:0, y:0, width:0, height:0 }
    const a = activeView === "home" && (state?.visible ?? true) ? rect(navigation) : zero
    const { x, y, width, height } = measuredNativeFrame(guest)
    const b = activeView === "home" ? { x, y, width, height } : zero
    const app = rect(appOutlet)
    const payload = { navigation: a, chat: b, home: activeView === "home" ? rect(titleOutlet) : zero,
      mcp: activeView === "mcp" ? app : zero, personalization: activeView === "personalization" ? app : zero, active: activeView }
    const key = JSON.stringify(payload)
    if (key === previous) return
    previous = key
    void input.geometry(payload).then(() => {
      if (!disposed && previous === key) frame.dataset.nativeActiveView = payload.active
    }).catch(cause => {
      if (!disposed) input.report(cause)
    })
  }
  const observer = new ResizeObserver(geometry)
  observer.observe(guest)
  observer.observe(navigation)
  observer.observe(chatPane)
  observer.observe(navPane)
  observer.observe(rail)
  observer.observe(titleOutlet)
  observer.observe(appOutlet)
  window.addEventListener("resize", geometry)
  geometry()
  function setView(view: ApplicationView) {
    if (disposed) return
    activeView = view
    frame.dataset.splitView = view
    owner.setState({ view, navigationOpen: (state?.visible ?? true) && view === "home" })
    railOwner.setView(view)
    button.disabled = !ready || busy || view !== "home"
    if (view === "home" && ready && !state) void update()
    geometry()
  }
  return { chatPane, setView, currentView: () => activeView, dispose() {
    disposed = true; stop(); stopLocale(); railOwner.dispose(); observer.disconnect(); window.removeEventListener("resize", geometry)
    button.removeEventListener("click", click)
    button.remove(); guest.remove(); navigation.remove(); titleOutlet.remove(); appOutlet.remove(); owner.dispose(); delete input.outlet.dataset.desktopApplications
  } }
}
