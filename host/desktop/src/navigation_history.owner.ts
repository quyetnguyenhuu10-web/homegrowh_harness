import type { DesktopNavigationLocation } from "./desktop_protocol.public.js"

const same = (a: DesktopNavigationLocation, b: DesktopNavigationLocation) =>
  a.view === b.view && a.conversationId === b.conversationId

/** Host-owned in-app navigation. No browser history, plugin imports or
 * session execution. A failed restore leaves the cursor unchanged.
 */
export function createNavigationHistory() {
  const entries: DesktopNavigationLocation[] = []
  let index = -1
  let pending = false
  let onNavigate: ((location: DesktopNavigationLocation) => Promise<void>) | null = null
  let onChange: () => void = () => undefined
  const snapshot = () => ({ current: entries[index] ?? null, canBack: !pending && index > 0,
    canForward: !pending && index >= 0 && index < entries.length - 1,
    pending, entries: [...entries], index })
  const visit = (location: DesktopNavigationLocation) => {
    if (!location.conversationId || !["home", "mcp"].includes(location.view))
      throw Error("Invalid Desktop navigation location")
    if (pending || (index >= 0 && same(entries[index]!, location))) return
    entries.splice(index + 1)
    entries.push({ ...location })
    index = entries.length - 1
    onChange()
  }
  const forgetConversation = (conversationId: string) => {
    const keptBeforeCursor = entries.slice(0, index + 1).filter(entry => entry.conversationId !== conversationId).length
    const remaining = entries.filter(entry => entry.conversationId !== conversationId)
    if (remaining.length === entries.length) return
    entries.splice(0, entries.length, ...remaining)
    index = entries.length ? Math.min(Math.max(keptBeforeCursor - 1, 0), entries.length - 1) : -1
    onChange()
  }
  const travel = async (direction: -1 | 1) => {
    const destination = index + direction
    if (pending || !onNavigate || destination < 0 || destination >= entries.length) return
    pending = true
    onChange()
    try {
      const target = entries[destination]!
      await onNavigate({ ...target })
      const newIndex = entries.indexOf(target)
      if (newIndex < 0) throw Error("Navigation destination was removed")
      index = newIndex
    } finally {
      pending = false
      onChange()
    }
  }
  return { snapshot, visit, forgetConversation, travel,
    setChangeListener(callback: () => void) { onChange = callback; onChange() },
    setNavigateHandler(callback: (location: DesktopNavigationLocation) => Promise<void>) {
      onNavigate = callback
      return () => { if (onNavigate === callback) onNavigate = null }
    },
  }
}

/** Only the Host paints the two buttons in the native-titlebar overlay.
 * The Chat Workspace declares destinations and handles restoration.
 */
export function installNavigationHistoryOwner(titlebar: HTMLElement) {
  const history = createNavigationHistory()
  const group = document.createElement("nav")
  group.className = "hh-titlebar-history"
  group.setAttribute("aria-label", "Lịch sử điều hướng")
  const icon = (name: "back" | "forward") => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    svg.setAttribute("viewBox", "0 0 24 24")
    svg.setAttribute("width", "17")
    svg.setAttribute("height", "17")
    svg.setAttribute("fill", "none")
    svg.setAttribute("stroke", "currentColor")
    svg.setAttribute("stroke-width", "1.8")
    svg.setAttribute("stroke-linecap", "round")
    svg.setAttribute("stroke-linejoin", "round")
    svg.setAttribute("aria-hidden", "true")
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
    path.setAttribute("d", name === "back" ? "m12 19-7-7 7-7M5 12h14" : "m12 5 7 7-7 7M19 12H5")
    svg.append(path)
    return svg
  }
  const button = (direction: -1 | 1, label: string) => {
    const element = document.createElement("button")
    element.type = "button"
    element.className = "hh-titlebar-history__button"
    element.setAttribute("aria-label", label)
    element.title = label
    element.append(icon(direction === -1 ? "back" : "forward"))
    element.addEventListener("click", () => {
      void history.travel(direction).catch(reason => console.error("Desktop navigation failed", reason))
    })
    return element
  }
  const back = button(-1, "Quay lại")
  const forward = button(1, "Tiến tới")
  group.append(back, forward)
  titlebar.append(group)
  history.setChangeListener(() => {
    const state = history.snapshot()
    back.disabled = !state.canBack
    forward.disabled = !state.canForward
  })
  const keyboard = (event: KeyboardEvent) => {
    if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey || event.repeat) return
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : null
    if (direction === null) return
    const state = history.snapshot()
    if (direction === -1 ? !state.canBack : !state.canForward) return
    event.preventDefault()
    void history.travel(direction).catch(reason => console.error("Desktop navigation failed", reason))
  }
  window.addEventListener("keydown", keyboard)
  return { visit: history.visit, forgetConversation: history.forgetConversation,
    setNavigateHandler: history.setNavigateHandler,
    dispose() { window.removeEventListener("keydown", keyboard); group.remove() },
  }
}
