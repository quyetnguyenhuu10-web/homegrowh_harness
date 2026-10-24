import { createRoot } from "react-dom/client"
import { GitPanel } from "./panel_view.js"
// oxlint-disable-next-line import/no-unassigned-import -- Legacy standalone frame owns its own layout CSS.
import "../../demo/shell.css"

await window.pluginPanel.shellReady()
const root = document.getElementById("hh-panel-react-root")
if (!root) throw Error("GitHub panel root is missing")
createRoot(root).render(<GitPanel
  setLayoutMode={mode => window.pluginPanel.setLayoutMode(mode)}
  onReady={() => window.pluginPanel.ready()}/>)
