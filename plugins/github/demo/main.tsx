import { createRoot } from "react-dom/client"
import { GitHubChanges } from "../src/index.js"
import type { ExplorerClient } from "../src/explorer/types.js"
// oxlint-disable-next-line import/no-unassigned-import -- demo document background
import "../src/panel/standalone-shell.css"

const root = document.getElementById("root")
if (!root) throw new Error("GitHub demo root is missing")
declare global {
  interface Window { githubExplorer: ExplorerClient }
}

createRoot(root).render(<GitHubChanges explorer={window.githubExplorer}/>)
