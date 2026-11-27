import { useEffect, useLayoutEffect, useState, useRef, useMemo, type ComponentType } from "react"
import type { GitOverviewSummary } from "../i18n/overview.contract.js"
import type { GitPanelProps } from "./panel_view.contract.js"
import type { GitHubChangesProps } from "../changes/changes.contract.js"
import { createPortal } from "react-dom"
import { createPanelExplorer, invokePanel } from "./client.js"
import { GitHubErrorBanner } from "./error_banner.js"
import { mountStandaloneGitPanel } from "./main.js"
import { registerEmbeddedGitRuntime } from "./embedded.runtime.js"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { overviewMessage } from "../i18n/overview.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- Lightweight shared skeleton for standalone and embedded launchers.
import "./boot.css"
// oxlint-disable-next-line import/no-unassigned-import -- Git owns its only panel presentation stylesheet.
import "./main.css"
// oxlint-disable-next-line import/no-unassigned-import -- Git's own split/frame styles.
import "./panel_layout.css"

export type PanelErrorNotice = { id: number; error: HHError }
// Git panel Public owns the sole transient notice stack and the corresponding
// timer/subscriber lifetime. It composes the canonical error Public API once.
let notices: readonly PanelErrorNotice[] = []
let nextId = 1
const timers = new Map<number, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
const publish = () => { for (const listener of listeners) listener() }

export function panelError(): HHError | null { return notices.at(-1)?.error ?? null }
export function panelErrors(): readonly PanelErrorNotice[] { return notices }
export function watchPanelError(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function reportPanelError(reason: unknown, operation: string): HHError {
  const error = is_hh_error(reason) ? reason :
    normalize_error(reason, { source: "github_ui", operation })
  // Polling the same failed request must not flood or restart visible notices.
  const raw = JSON.stringify(error)
  if (notices.some(notice => JSON.stringify(notice.error) === raw)) return error
  const notice = { id: nextId++, error }
  notices = [...notices, notice]
  while (notices.length > 5) clearPanelError(notices[0]!.id)
  timers.set(notice.id, setTimeout(() => clearPanelError(notice.id), 10_000))
  publish()
  return error
}

/** Without an ID, also releases all timers at panel teardown/test cleanup. */
export function clearPanelError(id?: number): void {
  const removed = notices.filter(notice => id === undefined || notice.id === id)
  if (!removed.length) return
  for (const notice of removed) {
    clearTimeout(timers.get(notice.id))
    timers.delete(notice.id)
  }
  notices = id === undefined ? [] : notices.filter(notice => notice.id !== id)
  publish()
}

/** Presentation views receive the single Public-owned error state explicitly. */
export const panelErrorStore = {
  subscribe: watchPanelError,
  snapshot: panelErrors,
  clear: clearPanelError,
}

/** Single Git panel UI. The launcher chooses only the Host layout adapter;
 * neither the embedded nor the standalone entrypoint clones this component.
 */
type LoadChanges = () => Promise<ComponentType<GitHubChangesProps>>

export function GitPanel({ setLayoutMode, onReady, onInitialStatus, publishOverview,
  loadChanges }: GitPanelProps & { loadChanges: LoadChanges }) {
  const explorer = useMemo(() => createPanelExplorer(reportPanelError), [])
  const [status, setStatus] = useState<{ root: { path: string; name: string }; git: boolean } | null>(null)
  const [noRepository, setNoRepository] = useState(false)
  const [repoEpoch, setRepoEpoch] = useState(0)
  const repositoryGeneration = useRef(0)
  useLayoutEffect(() => {
    const direct = document.body?.hasAttribute("data-hh-direct")
    const registry = direct ? undefined : (window as Window & { hostViewRegistry?: {
      registerBuffer(id: string, receive: (value: { repositoryPath: string } | null) => void): () => void
    } }).hostViewRegistry
    const load = (repositoryPath?: string) => {
      const current = ++repositoryGeneration.current
      setNoRepository(false)
      setStatus(null)
      setStartupFailed(false)
      setChanges(null)
      publishOverview?.({ state: "loading", ...overviewMessage("overview.repoLoading") })
      // Keep the existing sole repository listener and same panel instance.
      void (async () => {
        if (repositoryPath) await invokePanel("set_repository", { repositoryPath }, reportPanelError)
        if (current !== repositoryGeneration.current) return
        const value = await invokePanel<{ root: { path: string; name: string }; git: boolean } | null>(
          "repository_status", {}, reportPanelError)
        if (current !== repositoryGeneration.current) return
        clearPanelError()
        setStatus(value)
        setRepoEpoch(current)
        if (!value) { setNoRepository(true); publishOverview?.({state:"unavailable",...overviewMessage("overview.noRepository")}); return }
        if (!value.git) publishOverview?.({ state: "unavailable",
          ...overviewMessage("overview.notGit") })
      })().catch(() => {
        if (current !== repositoryGeneration.current) return
        setStartupFailed(true)
        publishOverview?.({ state: "error", ...overviewMessage("overview.repoError") })
      })
    }
    const unregister = registry?.registerBuffer("github", value => {
      if (value) { load(value.repositoryPath); return }
      ++repositoryGeneration.current
      setStatus(null); setChanges(null); setStartupFailed(false); setNoRepository(true)
      publishOverview?.({ state: "unavailable", ...overviewMessage("overview.noRepository") })
    })
    const events = direct ? new EventSource(new URL("repository-events",location.href)) : undefined
    if (events) events.onmessage = () => load()
    else if (!registry) load()
    return () => { ++repositoryGeneration.current; unregister?.(); events?.close() }
  }, [publishOverview])
  const publishChanges = useMemo(() => {
    const generation = repoEpoch
    return (summary: GitOverviewSummary) => {
      if (generation === repositoryGeneration.current) publishOverview?.(summary)
    }
  }, [repoEpoch, publishOverview])
  const [startupFailed, setStartupFailed] = useState(false)
  const [Changes, setChanges] = useState<ComponentType<GitHubChangesProps> | null>(null)
  useLayoutEffect(() => {
    setLayoutMode(status?.git && !startupFailed ? "split" : "fallback")
  }, [status?.git, startupFailed, setLayoutMode])
  useEffect(() => {
    if (!onReady) return
    const request = window.setTimeout(onReady, 0)
    return () => window.clearTimeout(request)
  }, [onReady])
  useEffect(() => {
    if (!onInitialStatus || (!noRepository && !startupFailed && (status === null || status.git))) return
    const frame = requestAnimationFrame(onInitialStatus)
    return () => cancelAnimationFrame(frame)
  }, [onInitialStatus, status, startupFailed, noRepository])
  useEffect(() => {
    if (!status?.git) return
    let active = true
    void loadChanges()
      .then(component => { if (active) setChanges(() => component); return undefined })
      .catch(cause => {
        if (!active) return
        reportPanelError(cause, "load_changes_ui")
        setStartupFailed(true)
        publishOverview?.({ state: "error", ...overviewMessage("overview.uiError") })
      })
    return () => { active = false }
  }, [status?.git, repoEpoch, publishOverview, loadChanges])
  const fallback = noRepository ? <div className="github-panel-not-repo" role="status"><strong>Chưa chọn repository</strong></div>
    : startupFailed ? <div className="github-panel-not-repo" role="status">
      <strong>Không thể tải dữ liệu Git</strong>
      <span>GitHub đã nhận lỗi. Chi tiết nằm trong banner của panel.</span>
    </div> : status && !status.git ? <div className="github-panel-not-repo">
      <div className="github-panel-not-repo__icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="34" height="34" fill="none"
          stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
          <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2z"/>
          <path d="m9 12 6 6m0-6-6 6"/>
        </svg>
      </div>
      <strong>Thư mục này không phải Git repository</strong>
      <span>Không có dữ liệu Branch, Commit hoặc Git diff để hiển thị.</span>
      <code title={status.root.path}>{status.root.path}</code>
    </div> : <div className="github-panel-boot" role="status" aria-label="Đang kiểm tra Git repository">
      <div className="github-panel-boot__toolbar"><span/><span/></div>
      <div className="github-panel-boot__columns"><div/><div/></div>
    </div>
  const fallbackSlot = document.getElementById("hh-panel-fallback")
  const overlaySlot = document.getElementById("hh-panel-overlay")
  if (!fallbackSlot || !overlaySlot) throw Error("Host Git panel presentation slots are missing")
  return <>
    {status?.git && !startupFailed && Changes &&
      <Changes key={repoEpoch} explorer={explorer} showInlineErrors={false} onMount={onInitialStatus} onSummary={publishChanges}/>}
    {createPortal(fallback, fallbackSlot)}
    {createPortal(<GitHubErrorBanner store={panelErrorStore}/>, overlaySlot)}
  </>
}

// The executable composition root supplies the independently chunked review
// capability. A single panel implementation owns all mounted React state.
export async function startGitPanel(loadChanges: LoadChanges): Promise<void> {
  if (typeof window === "undefined") return
  const ComposedGitPanel = (props: GitPanelProps) =>
    <GitPanel {...props} loadChanges={loadChanges}/>
  if (window.pluginPanel) await mountStandaloneGitPanel(ComposedGitPanel)
  else if (document.body?.hasAttribute("data-hh-direct") || window.hostViewRegistry) registerEmbeddedGitRuntime(ComposedGitPanel)
}
