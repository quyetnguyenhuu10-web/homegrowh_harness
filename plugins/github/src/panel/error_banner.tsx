import { useEffect, useRef, useState, useSyncExternalStore } from "react"
// oxlint-disable-next-line import/no-unassigned-import -- plugin banner has its own CSS
import "./error_banner.css"

/** Presentation port: only the displayed fields of the original HHError. */
type BannerError = {
  readonly source: string
  readonly operation: string
  readonly message: string
  readonly causes: readonly BannerError[]
}
type PanelErrorNotice = { readonly id: number; readonly error: BannerError }
export type PanelErrorStore = {
  subscribe(listener: () => void): () => void
  snapshot(): readonly PanelErrorNotice[]
  clear(id?: number): void
}

function BannerIcon({ name }: { name: "error" | "down" | "up" | "copy" | "check" | "close" }) {
  return <svg width={name === "error" ? 18 : 16} height={name === "error" ? 18 : 16}
    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "error" && <><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></>}
    {name === "down" && <path d="m6 9 6 6 6-6"/>}
    {name === "up" && <path d="m6 15 6-6 6 6"/>}
    {name === "copy" && <><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></>}
    {name === "check" && <path d="m5 12 4 4L19 6"/>}
    {name === "close" && <path d="m18 6-12 12M6 6l12 12"/>}
  </svg>
}

function ErrorNotice({ notice, clear }: { notice: PanelErrorNotice; clear(id: number): void }) {
  const [expanded, setExpanded] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "unavailable">("idle")
  const copying = useRef(false)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    if (copyState !== "copied") return
    const timer = setTimeout(() => setCopyState("idle"), 2_000)
    return () => clearTimeout(timer)
  }, [copyState])
  const raw = JSON.stringify(notice.error, null, 2)
  let detail = notice.error
  while (detail.causes.length) detail = detail.causes[0]!
  const detailsId = `github-error-details-${notice.id}`
  const copy = async () => {
    if (copying.current) return
    copying.current = true
    setCopyState("copying")
    try {
      if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
      await navigator.clipboard.writeText(raw)
      if (mounted.current) setCopyState("copied")
    } catch {
      // A clipboard failure stays local; never replace the original error.
      if (mounted.current) setCopyState("unavailable")
    } finally { copying.current = false }
  }
  return <article className="github-panel-error-banner" role="alert">
    <span className="github-panel-error-banner__icon"><BannerIcon name="error"/></span>
    <div className="github-panel-error-banner__body">
      <div className="github-panel-error-banner__summary" title={`${detail.source} · ${detail.operation}`}>
        {detail.message}
      </div>
      {expanded && <pre id={detailsId} className="github-panel-error-banner__details" tabIndex={0}>{raw}</pre>}
      {copyState === "unavailable" && <span className="github-panel-error-banner__copy-status" role="status">Không thể sao chép lỗi</span>}
    </div>
    <button type="button" title="Xem chi tiết lỗi" aria-label={expanded ? "Ẩn chi tiết lỗi" : "Xem chi tiết lỗi"}
      aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(value => !value)}>
      <BannerIcon name={expanded ? "up" : "down"}/>
    </button>
    <button type="button" title={copyState === "copied" ? "Đã sao chép" : "Sao chép lỗi đầy đủ"}
      aria-label={copyState === "copied" ? "Đã sao chép lỗi" : "Sao chép lỗi đầy đủ"}
      disabled={copyState === "copying"} onClick={() => { void copy() }}>
      <BannerIcon name={copyState === "copied" ? "check" : "copy"}/>
    </button>
    <button type="button" title="Đóng thông báo" aria-label="Đóng thông báo lỗi"
      onClick={() => clear(notice.id)}><BannerIcon name="close"/></button>
  </article>
}

/** GitHub-owned portal overlay: same presentation/lifetime as Chat Workspace,
 * without importing its internal renderer or sharing domain error state. */
export function GitHubErrorBanner({ store }: { store: PanelErrorStore }) {
  const notices = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
  useEffect(() => () => store.clear(), [store])
  if (!notices.length) return null
  return <div className="github-panel-error-stack" role="region" aria-label="Thông báo lỗi">
    {notices.map(notice => <ErrorNotice key={notice.id} notice={notice} clear={store.clear}/>)}
  </div>
}
