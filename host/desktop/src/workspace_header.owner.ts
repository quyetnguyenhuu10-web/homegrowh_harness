import { createElement, SquarePen } from "lucide"

export type WorkspaceHeaderState = {
  revision: number
  conversationId: string | null
  title: string
  navigationWidth: number
  view: "home" | "mcp" | "personalization"
}

/** A DOM header, not a second renderer. Title is a frontend API projection. */
export function installWorkspaceHeader(input: {
  outlet: HTMLElement
  newChat(): Promise<void>
  attachOverview(anchor: HTMLElement): () => void
  report(cause: unknown): void
  externalTitle?: boolean
}) {
  const row = document.createElement("header")
  row.id = "hh-host-chat-header"
  row.className = "chat-header"
  const button = document.createElement("button")
  button.type = "button"; button.className = "chat-header__new-chat"
  button.title = "Cuộc trò chuyện mới"; button.setAttribute("aria-label", button.title)
  button.append(createElement(SquarePen, { width: 18, height: 18, "stroke-width": 1.8, "aria-hidden": "true" }))
  button.hidden = true
  const heading = document.createElement("h1"); heading.className = "chat-header__title"
  const title = document.createElement("span"); title.className = "chat-header__title-text"
  heading.append(title)
  const actions = document.createElement("div"); actions.className = "chat-header__layout-actions"
  const overview = document.createElement("span"); overview.id = "hh-host-overview-anchor"
  actions.append(overview)
  if (!input.externalTitle) row.append(button, heading)
  row.append(actions)
  input.outlet.prepend(row)
  const detachOverview = input.attachOverview(overview)
  let revision = -1, disposed = false, busy = false
  const measure = () => {
    const hidden = Math.max(0, Math.ceil(title.scrollWidth - heading.clientWidth))
    heading.classList.toggle("is-overflowing", hidden > 0)
    heading.style.setProperty("--chat-header-title-shift", `-${hidden}px`)
    heading.style.setProperty("--chat-header-title-duration", `${Math.max(1, Math.round(hidden / 36 * 1000))}ms`)
  }
  const observer = new ResizeObserver(measure)
  observer.observe(heading); observer.observe(title)
  button.addEventListener("click", () => {
    if (disposed || busy) return
    busy = true; button.disabled = true
    void input.newChat().catch(input.report).finally(() => {
      busy = false; if (!disposed) button.disabled = false
    })
  })
  return {
    update(state: WorkspaceHeaderState) {
      if (disposed || state.revision < revision) return
      revision = state.revision
      title.textContent = state.title
      heading.title = state.title
      row.dataset.conversationId = state.conversationId ?? ""
      row.dataset.view = state.view
      button.hidden = state.navigationWidth > 1 || state.view !== "home"
      actions.hidden = state.view !== "home"
      row.hidden = state.view !== "home"
      measure()
    },
    dispose() { disposed = true; detachOverview(); observer.disconnect(); row.remove() },
  }
}
