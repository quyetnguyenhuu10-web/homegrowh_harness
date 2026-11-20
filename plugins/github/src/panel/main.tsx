import { createRoot } from "react-dom/client"
import type { ComponentType } from "react"
import type { GitPanelProps } from "./panel_view.contract.js"
// oxlint-disable-next-line import/no-unassigned-import -- Legacy standalone frame owns its own layout CSS.
import "./standalone-shell.css"

/** A standalone browser mount is composed by the Public GitPanel owner; this
 * adapter never imports the renderer and never creates a second implementation. */
export async function mountStandaloneGitPanel(GitPanel: ComponentType<GitPanelProps>): Promise<void> {
  await window.pluginPanel.shellReady()
  const root = document.getElementById("hh-panel-react-root")
  if (!root) throw Error("GitHub panel root is missing")
  document.body.classList.add("github-panel-standalone")
  createRoot(root).render(<GitPanel
    setLayoutMode={mode => window.pluginPanel.setLayoutMode(mode)}
    onReady={() => window.pluginPanel.ready()}/>)
}
