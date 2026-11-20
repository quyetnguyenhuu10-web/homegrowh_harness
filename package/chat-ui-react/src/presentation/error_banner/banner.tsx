// Banner lifecycle implementation shared by the Public entry and chat owner.
import { useEffect, useState } from "react"
import type { BannerNotice, BannerStatus, ErrorBannerApi, PersistenceWarning } from "../chat_container/types.contract.js";
import { Icon } from "../icons.shared_leaf.js"
export { displayErrorMessage } from "../display_error.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- banner stylesheet
import "./styles.css"

const MAX_VISIBLE_NOTICES = 5
const NOTICE_LIFETIME_MS = 10_000

/** The UI owns a bounded, oldest-first stack of transient notices. */
export function createErrorBanner(): ErrorBannerApi {
  let notices: BannerNotice[] = []
  let nextId = 1
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const listeners = new Set<(value: readonly BannerNotice[]) => void>()
  const publish = () => {
    const snapshot = notices
    for (const listener of listeners) listener(snapshot)
  }
  const clearTimer = (id: number) => {
    const timer = timers.get(id)
    if (timer !== undefined) clearTimeout(timer)
    timers.delete(id)
  }
  const dismiss = (id?: number) => {
    if (id === undefined) {
      if (notices.length === 0) return
      for (const notice of notices) clearTimer(notice.id)
      notices = []
      publish()
      return
    }
    const next = notices.filter(notice => notice.id !== id)
    if (next.length === notices.length) return
    clearTimer(id)
    notices = next
    publish()
  }
  return {
    show(summary: string, raw: string, status: BannerStatus) {
      const notice: BannerNotice = { id: nextId++, summary, raw, status }
      notices = [...notices, notice]
      while (notices.length > MAX_VISIBLE_NOTICES) {
        const oldest = notices[0]
        if (!oldest) break
        clearTimer(oldest.id)
        notices = notices.slice(1)
      }
      // Fatal Send/provider errors must remain visible until explicitly dismissed.
      // A ten-second auto-hide previously made asynchronous failures look silent.
      if (status !== "error")
        timers.set(notice.id, setTimeout(() => dismiss(notice.id), NOTICE_LIFETIME_MS))
      publish()
    },
    current: () => notices.at(-1) ?? null,
    all: () => notices,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    dismiss,
    dispose() {
      for (const notice of notices) clearTimer(notice.id)
      notices = []
      listeners.clear()
    },
  }
}

type CopyState = { id: number; status: "copying" | "copied" | "unavailable" } | null

/** Stacked error notices with per-notice detail, copy and dismiss controls. */
export function ErrorBanner({ banner, copyText, persistenceWarning }: {
  banner: ErrorBannerApi; copyText?: (text: string) => Promise<void>;
  persistenceWarning?: PersistenceWarning | null
}) {
  const [notices, setNotices] = useState<readonly BannerNotice[]>(() => banner.all())
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set())
  const [copyState, setCopyState] = useState<CopyState>(null)
  useEffect(() => banner.subscribe(next => {
    setNotices(next)
    setExpanded(current => {
      const visible = new Set(next.map(notice => notice.id))
      const kept = new Set([...current].filter(id => visible.has(id)))
      return kept.size === current.size ? current : kept
    })
    setCopyState(null)
  }), [banner])
  useEffect(() => {
    if (!copyState || copyState.status !== "copied") return undefined
    const timeout = setTimeout(() => setCopyState(null), 2_000)
    return () => clearTimeout(timeout)
  }, [copyState])

  const copyRaw = async (notice: BannerNotice) => {
    if (copyState?.id === notice.id && copyState.status === "copying") return
    setCopyState({ id: notice.id, status: "copying" })
    try {
      if (copyText) await copyText(notice.raw)
      else {
        if (typeof navigator === "undefined" || !navigator.clipboard?.writeText)
          throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(notice.raw)
      }
      setCopyState({ id: notice.id, status: "copied" })
    } catch {
      setCopyState({ id: notice.id, status: "unavailable" })
    }
  }
  const toggleDetails = (id: number) => setExpanded(current => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  if (notices.length === 0 && !persistenceWarning) return null
  return <div className="error-banner-stack" role="region" aria-label="Thông báo lỗi">
    {persistenceWarning && <article className="error-banner warning persistence-warning" role="status" aria-live="polite">
      <span className="error-banner__status-icon" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="9"/>
          <path d="M12 8v5M12 16h.01"/>
        </svg>
      </span>
      <div className="error-banner__body">
        <div className="error-banner__summary">DB chưa lưu {persistenceWarning.pending} sự kiện</div>
      </div>
    </article>}
    {notices.map(notice => {
      const isExpanded = expanded.has(notice.id)
      const currentCopy = copyState?.id === notice.id ? copyState.status : "idle"
      const detailsId = `error-banner-details-${notice.id}`
      return <article key={notice.id} className={`error-banner ${notice.status}`} role="alert">
        <span className="error-banner__status-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9"/>
            <path d="M12 8v5M12 16h.01"/>
          </svg>
        </span>
        <div className="error-banner__body">
          <div className="error-banner__summary">{notice.summary}</div>
          {isExpanded && <pre id={detailsId} className="error-banner__details" tabIndex={0}>{notice.raw}</pre>}
          {currentCopy === "unavailable" && <span className="error-banner__copy-status" role="status">
            Không thể sao chép lỗi
          </span>}
        </div>
        <button type="button" className="error-banner__detail-button" title="Xem chi tiết lỗi"
          aria-label={isExpanded ? "Ẩn chi tiết lỗi" : "Xem chi tiết lỗi"} aria-expanded={isExpanded}
          aria-controls={detailsId} onClick={() => toggleDetails(notice.id)}>
          <Icon name={isExpanded ? "chevron-up" : "down"} size={16}/>
        </button>
        <button type="button" className={`error-banner__copy-button${currentCopy === "copied" ? " is-copied" : ""}`}
          title={currentCopy === "copied" ? "Đã sao chép" : "Sao chép lỗi"}
          aria-label={currentCopy === "copied" ? "Đã sao chép lỗi" : "Sao chép lỗi"}
          disabled={currentCopy === "copying"} onClick={() => { void copyRaw(notice) }}>
          <Icon name={currentCopy === "copied" ? "check" : "copy"} size={15}/>
        </button>
        <button type="button" className="error-banner__dismiss-button" title="Đóng thông báo"
          aria-label="Đóng thông báo lỗi" onClick={() => banner.dismiss(notice.id)}>
          <Icon name="close" size={16}/>
        </button>
      </article>
    })}
  </div>
}
