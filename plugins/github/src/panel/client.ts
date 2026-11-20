import type { ExplorerClient, ExplorerFileView, GitChangeScope } from "../explorer/types.js"

declare global {
  interface Window { pluginPanel: {
    shellReady(): Promise<void>
    setLayoutMode(mode: "split" | "fallback"): void
    ready(): void
  } }
}

/** The Public panel composes presentation error state at its boundary.
 * Transport never owns or imports the renderer's notification state. */
type ReportError = (cause: unknown, operation: string) => void
export async function invokePanel<T>(operation: string, args: Record<string, unknown> = {},
  onError?: ReportError): Promise<T> {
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
    onError?.(cause, operation)
    throw cause
  }
}

export function createPanelExplorer(reportError: ReportError): ExplorerClient {
  let revision = -1
  let unreachable = false
  let checking = false
  const listeners = new Set<(directory: string | null) => void>()
  let interval: ReturnType<typeof setInterval> | undefined
  const invoke = <T,>(operation: string, args: Record<string, unknown> = {}) =>
    invokePanel<T>(operation, args, reportError)
  const poll = async () => {
    if (checking) return
    checking = true
    try {
      const result = await invoke<{ revision: number }>("revision")
      if (unreachable || revision >= 0 && revision !== result.revision)
        for (const listener of listeners) listener(null)
      unreachable = false
      revision = result.revision
    } catch {
      // Report disconnect once, not another Git diff refresh on every poll.
      // A successful reconnect emits one more invalidation to resume live data.
      if (!unreachable) for (const listener of listeners) listener(null)
      unreachable = true
    } finally { checking = false }
  }
  return {
  root: () => invoke("root"),
  comparisonRefs: () => invoke("comparison_refs"),
  commits: base => invoke("commits", { base }),
  branchDirectory: (path, ref) => invoke("branch_directory", { path, ref }),
  readBranchFile: (path, ref) => invoke("branch_file", { path, ref }),
  changes: (scope: GitChangeScope, base?: string, commit?: string, withStats?: boolean) =>
    invoke("changes", { scope, base, commit, withStats }),
  readChangeDiff: (path, scope, base, commit, previousPath): Promise<ExplorerFileView> =>
    invoke("change_diff", { path, scope, base, commit, previousPath }),
  loadDirectory: path => invoke("directory", { path }),
  loadStats: (path, files) => invoke("directory_stats", { path, files }),
  readFileDiff: path => invoke("file_diff", { path }),
  releaseDirectory: async path => { await invoke("release_directory", { path }) },
  onDirectoryChanged(listener) {
    listeners.add(listener)
    if (!interval) { void poll(); interval = setInterval(() => { void poll() }, 1200) }
    return () => {
      listeners.delete(listener)
      if (!listeners.size && interval) {
        clearInterval(interval); interval = undefined
        revision = -1
        unreachable = false
      }
    }
  },
  }
}
