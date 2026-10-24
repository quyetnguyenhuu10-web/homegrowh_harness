import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { GitPanel } from "./panel_view.js"
import { installPanelDividerOwner } from "./divider.js"

// Heavy view runtime is intentionally absent from embedded.ts (the boot).
window.hhGitPanelRuntime = {
  mount(frame, onInitialStatus) {
    const disposeDivider = installPanelDividerOwner()
    const element = frame.querySelector("#hh-panel-react-root")
    if (!element) { disposeDivider(); throw Error("Git runtime mount root is missing") }
    const root = createRoot(element)
    root.render(createElement(GitPanel, {
      setLayoutMode(mode: "split" | "fallback") { frame.dataset.content = mode },
      onInitialStatus,
    }))
    return () => {
      root.unmount()
      disposeDivider()
    }
  },
}
