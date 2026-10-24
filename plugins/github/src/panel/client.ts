import type { ExplorerClient, ExplorerFileView, GitChangeScope } from "../explorer/types.js"
import { reportPanelError } from "./error_state.js"

declare global {
  interface Window { pluginPanel: {
    shellReady(): Promise<void>
    setLayoutMode(mode: "split" | "fallback"): void
    ready(): void
  } }
}

export async function invokePanel<T>(operation: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    // Git data flows directly between this renderer and its plugin-owned server.
    // Neither Host Desktop nor Plugin Service transports diffs or file contents.
    const base = typeof document === "undefined" ? undefined :
      document.getElementById("hh-panel-shell")?.dataset.apiBase
    const response = await fetch(base ? new URL("api", base) : "./api", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation, args }), cache: "no-store" })
    const result: unknown = await response.json()
    if (typeof result !== "object" || result === null || !("error" in result) || !("value" in result))
      throw Error(`Invalid GitHub response (HTTP ${response.status})`)
    if (result.error !== null) throw result.error
    if (!response.ok) throw Error(`GitHub request failed (HTTP ${response.status})`)
    return result.value as T
  } catch (cause) {
    // Keep the exact HHError from the Plugin Service or Host transport. GitHub
    // decides how to present it, including errors from lazy tree requests.
    reportPanelError(cause, operation)
    throw cause
  }
}

let revision = -1
const listeners = new Set<(directory: string | null) => void>()
let interval: ReturnType<typeof setInterval> | undefined
const poll = async () => {
  try {
    const result = await invokePanel<{ revision: number }>("revision")
    if (revision >= 0 && revision !== result.revision) {
      for (const listener of listeners) listener(null)
    }
    revision = result.revision
  } catch { /* invokePanel already notified GitHub's banner. Retry next poll. */ }
}

export const explorer: ExplorerClient = {
  root: () => invokePanel("root"),
  comparisonRefs: () => invokePanel("comparison_refs"),
  commits: base => invokePanel("commits", { base }),
  branchDirectory: (path, ref) => invokePanel("branch_directory", { path, ref }),
  readBranchFile: (path, ref) => invokePanel("branch_file", { path, ref }),
  changes: (scope: GitChangeScope, base?: string, commit?: string, withStats?: boolean) =>
    invokePanel("changes", { scope, base, commit, withStats }),
  readChangeDiff: (path, scope, base, commit, previousPath): Promise<ExplorerFileView> =>
    invokePanel("change_diff", { path, scope, base, commit, previousPath }),
  loadDirectory: path => invokePanel("directory", { path }),
  loadStats: (path, files) => invokePanel("directory_stats", { path, files }),
  readFileDiff: path => invokePanel("file_diff", { path }),
  releaseDirectory: async path => { await invokePanel("release_directory", { path }) },
  onDirectoryChanged(listener) {
    listeners.add(listener)
    if (!interval) { void poll(); interval = setInterval(() => { void poll() }, 1200) }
    return () => {
      listeners.delete(listener)
      if (!listeners.size && interval) { clearInterval(interval); interval = undefined }
    }
  },
}
