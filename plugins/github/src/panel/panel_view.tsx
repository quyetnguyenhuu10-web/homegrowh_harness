import { useEffect, useLayoutEffect, useState } from "react"
import { createPortal } from "react-dom"
import { explorer, invokePanel } from "./client.js"
import { GitHubErrorBanner } from "./error_banner.js"
import { reportPanelError } from "./error_state.js"
// oxlint-disable-next-line import/no-unassigned-import -- Lightweight shared skeleton for standalone and embedded launchers.
import "./boot.css"
// oxlint-disable-next-line import/no-unassigned-import -- Git owns its only panel presentation stylesheet.
import "./main.css"
// oxlint-disable-next-line import/no-unassigned-import -- Git's own split/frame styles.
import "./panel_layout.css"

/** Single Git panel UI. The launcher chooses only the Host layout adapter;
 * neither the embedded nor the standalone entrypoint clones this component.
 */
export function GitPanel({ setLayoutMode, onReady, onInitialStatus }: {
  setLayoutMode(mode: "split" | "fallback"): void
  onReady?: () => void
  onInitialStatus?: () => void
}) {
  const [status, setStatus] = useState<{ root: { path: string; name: string }; git: boolean } | null>(null)
  const [repoEpoch, setRepoEpoch] = useState(0)
  useEffect(() => {
    const registry = (window as Window & { hostViewRegistry?: {
      registerBuffer(id: string, receive: (value: { repositoryPath: string }) => void): () => void
    } }).hostViewRegistry
    return registry?.registerBuffer("github", () => {
      setStatus(null)
      setStartupFailed(false)
      setChanges(null)
      setRepoEpoch(value => value + 1)
    })
  }, [])
  const [startupFailed, setStartupFailed] = useState(false)
  const [Changes, setChanges] = useState<typeof import("../changes/changes.public.js").GitHubChanges | null>(null)
  useLayoutEffect(() => {
    setLayoutMode(status?.git && !startupFailed ? "split" : "fallback")
  }, [status?.git, startupFailed, setLayoutMode])
  useEffect(() => {
    if (!onReady) return
    const request = window.setTimeout(onReady, 0)
    return () => window.clearTimeout(request)
  }, [onReady])
  useEffect(() => {
    if (!onInitialStatus || (!startupFailed && (status === null || status.git))) return
    const frame = requestAnimationFrame(onInitialStatus)
    return () => cancelAnimationFrame(frame)
  }, [onInitialStatus, status, startupFailed])
  useEffect(() => {
    let active = true
    void invokePanel<{ root: { path: string; name: string }; git: boolean }>("repository_status")
      .then(value => { if (active) setStatus(value) })
      .catch(() => { if (active) setStartupFailed(true) })
    return () => { active = false }
  }, [repoEpoch])
  useEffect(() => {
    if (!status?.git) return
    let active = true
    void import("../changes/changes.public.js")
      .then(module => { if (active) setChanges(() => module.GitHubChanges) })
      .catch(cause => {
        if (!active) return
        reportPanelError(cause, "load_changes_ui")
        setStartupFailed(true)
      })
    return () => { active = false }
  }, [status?.git])
  const fallback = startupFailed ? <div className="github-panel-not-repo" role="status">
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
      <Changes key={repoEpoch} explorer={explorer} showInlineErrors={false} onMount={onInitialStatus}/>}
    {createPortal(fallback, fallbackSlot)}
    {createPortal(<GitHubErrorBanner/>, overlaySlot)}
  </>
}
