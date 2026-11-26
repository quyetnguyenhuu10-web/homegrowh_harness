type OverviewPresentation = { visible: boolean; html: string }

/** The actual Overview controller, summaries and callbacks stay in the Host.
 * A WebContentsView is natively ABOVE BrowserWindow DOM, so its existing
 * chat renderer paints a presentation-only copy over the chat. Actions go
 * back to the original Host buttons through authenticated IPC. No separate
 * popup process, React tree, store, or backend subscription is created. */
export function installNativeOverviewMirror(
  kind: "primary" | "sidebar" | "vendor",
  subscribe: ((listener: (value: OverviewPresentation) => void) => () => void) | undefined,
  dispatch: ((action: string) => Promise<void>) | undefined,
  target: Document = document,
  parent: HTMLElement = target.body,
): () => void {
  if (kind !== "primary" || !subscribe || !dispatch) return () => {}
  const mirror = target.createElement("section")
  mirror.id = parent === target.body ? "hh-native-overview-mirror" : "hh-overview-panel"
  mirror.className = parent === target.body ? "hh-overview-panel hh-native-overview-mirror" : "hh-overview-panel"
  mirror.hidden = true
  parent.append(mirror)
  const click = (event: Event) => {
    if (mirror.hidden || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>("button[data-hh-overview-action]")
    const action = button?.dataset.hhOverviewAction
    if (action) void dispatch(action).catch(cause => console.error("Native Overview action failed", cause))
  }
  mirror.addEventListener("click", click)
  const stop = subscribe(value => {
    if (!value.visible) { mirror.hidden = true; return }
    const scrollTop = mirror.scrollTop
    const focusedAction = mirror.contains(target.activeElement)
      ? target.activeElement?.closest?.("button[data-hh-overview-action]")
        ?.getAttribute("data-hh-overview-action") : null
    // Source HTML is created by the trusted Host's Overview renderer using
    // textContent, not by a provider. Drop active HTML/handler attributes
    // before importing it into the privileged chat page nonetheless.
    const parsed = new DOMParser().parseFromString(value.html, "text/html")
    const source = parsed.querySelector("section.hh-overview-panel")
    if (!source) { mirror.hidden = true; return }
    source.querySelectorAll("script,iframe,object,embed,form,link,style,meta,base")
      .forEach(element => element.remove())
    for (const element of [source, ...source.querySelectorAll("*")]) {
      for (const attribute of [...element.attributes]) {
        if (/^on/i.test(attribute.name) || /^(href|src|xlink:href)$/i.test(attribute.name)
          && /^(?:javascript|data:text\/html):/i.test(attribute.value.trim()))
          element.removeAttribute(attribute.name)
      }
    }
    mirror.replaceChildren(...[...source.childNodes].map(node => target.importNode(node, true)))
    mirror.setAttribute("aria-label", source.getAttribute("aria-label") ?? "Overview")
    mirror.hidden = false
    mirror.scrollTop = scrollTop
    if (focusedAction) {
      for (const button of mirror.querySelectorAll<HTMLButtonElement>("button[data-hh-overview-action]")) {
        if (button.dataset.hhOverviewAction === focusedAction) { button.focus(); break }
      }
    }
  })
  return () => {
    stop()
    mirror.removeEventListener("click", click)
    mirror.remove()
  }
}
