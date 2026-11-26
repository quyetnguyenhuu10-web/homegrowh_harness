import { createElement, PanelRight } from "lucide"

/** One Host-owned Right Panel control lives outside the collapsible outlet.
 * React receives an intent and never mounts a competing header button. */
export function createRightPanelHeaderIcon() {
  const icon = createElement(PanelRight, { width: 17, height: 17,
    "stroke-width": 1.8, "aria-hidden": "true" })
  // Match the SDK Left Panel icon: keep the Lucide frame/partition muted,
  // while the panel-side fill follows aria-pressed through Host CSS only.
  const activeFill = document.createElementNS("http://www.w3.org/2000/svg", "path")
  activeFill.setAttribute("class", "hh-right-panel__active-fill")
  activeFill.setAttribute("d", "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4Z")
  activeFill.setAttribute("fill", "currentColor")
  activeFill.setAttribute("stroke", "none")
  icon.prepend(activeFill) // Paint the existing Lucide outline and divider on top.
  return icon
}
export function installRightPanelHeaderToggle(button: HTMLButtonElement,
  setLayoutState: (state: { panel: "closed"; rail: boolean }) => void): () => void {
  button.append(createRightPanelHeaderIcon())
  const click = () => {
    const panel = document.getElementById("hh-host-panel")
    if (!panel) return
    const open = panel.dataset.shellOpen !== "true"
    // Commit the physical Host toggle before dispatching React intent.
    // Otherwise rapid clicks all read the same stale panel dataset while
    // React batches their state updates and the tab owner can re-enter.
    setLayoutState({ panel: "closed", rail: open })
    window.dispatchEvent(new window.CustomEvent("hh:host-right-panel-toggle", {
      detail: { open },
    }))
  }
  button.addEventListener("click", click)
  return () => { button.removeEventListener("click", click) }
}
