import { useCallback, useEffect, useId, useRef, useState } from "react"
/** The Public renderer composes the canonical HHError type guard and normalizer.
 * This hook exclusively owns banner state, deduplication and dismissal. */
type FileIssue = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: FileIssue[]
}
type FileIssueOwner = {
  isError(value: unknown): value is FileIssue
  normalizeError(cause: unknown, context: { source: string; operation: string }): FileIssue
}

type Notice = { id: number; status: "error" | "success"; summary: string; raw: string }
type Glyph = "error" | "check" | "down" | "up" | "copy" | "close"

function GlyphIcon({ name }: { name: Glyph }) {
  return <svg width={name === "error" ? 18 : 16} height={name === "error" ? 18 : 16}
    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "error" && <circle cx="12" cy="12" r="9"/>}
    {name === "copy" && <rect x="9" y="9" width="13" height="13" rx="2"/>}
    <path d={name === "down" ? "m6 9 6 6 6-6"
      : name === "up" ? "m6 15 6-6 6 6"
      : name === "check" ? "m5 12 4 4L19 6"
      : name === "close" ? "m18 6-12 12M6 6l12 12"
      : name === "copy" ? "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
      : "M12 8v5M12 16h.01"}/>
  </svg>
}

function NoticeCard({ notice, dismiss, onError, onCopySuccess }: {
  notice: Notice; dismiss(id: number): void; onError(cause: unknown): void;
  onCopySuccess(summary: string): void
}) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const control = (label: string, glyph: Glyph, action: () => void) =>
    <button type="button" aria-label={label} title={label} onClick={action}>
      <GlyphIcon name={glyph}/>
    </button>
  return <article className={"of-notification " + notice.status}
    role={notice.status === "error" ? "alert" : "status"}>
    <span className="of-notification__icon"><GlyphIcon name={notice.status === "error" ? "error" : "check"}/></span>
    <div className="of-notification__body">
      <div className="of-notification__summary">{notice.summary}</div>
      <pre id={detailsId} className="of-notification__details" tabIndex={0} hidden={!expanded} data-no-i18n>{notice.raw}</pre>
    </div>
    <button type="button" title={expanded ? "Ẩn chi tiết" : "Xem chi tiết"}
      aria-label={expanded ? "Ẩn chi tiết" : "Xem chi tiết"}
      aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(value => !value)}><GlyphIcon name={expanded ? "up" : "down"}/></button>
    {control("Sao chép chi tiết", "copy", () => {
      void navigator.clipboard.writeText(notice.raw)
        .then(() => onCopySuccess("Đã sao chép chi tiết"))
        .catch(onError)
    })}
    {control("Đóng thông báo", "close", () => dismiss(notice.id))}
  </article>
}

/** Copy success is the ONLY transient banner (1500ms). All errors require X. */
export function useFileNotifications({ isError, normalizeError }: FileIssueOwner) {
  const [notices, setNotices] = useState<Notice[]>([])
  const nextId = useRef(0)
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id)
    if (timer !== undefined) clearTimeout(timer)
    timers.current.delete(id)
    setNotices(previous => previous.filter(item => item.id !== id))
  }, [])
  const onError = useCallback((cause: unknown) => {
    const issue = isError(cause) ? cause
      : normalizeError(cause, { source: "open-file", operation: "panel" })
    const raw = JSON.stringify(issue, null, 2)
    let detail = issue
    while (detail.causes.length) detail = detail.causes[0]!
    const notice: Notice = { id: ++nextId.current, summary: detail.message, raw, status: "error" }
    setNotices(previous => previous.some(item => item.status === "error" && item.raw === raw)
      ? previous : [...previous, notice].slice(-5))
  }, [isError, normalizeError])
  const onCopySuccess = useCallback((summary: string) => {
    const id = ++nextId.current
    const notice: Notice = { id, summary, raw: summary, status: "success" }
    setNotices(previous => [...previous, notice].slice(-5))
    timers.current.set(id, setTimeout(() => dismiss(id), 1500))
  }, [dismiss])
  useEffect(() => {
    const live = new Set(notices.map(notice => notice.id))
    for (const [id, timer] of timers.current) if (!live.has(id)) {
      clearTimeout(timer); timers.current.delete(id)
    }
  }, [notices])
  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer)
    timers.current.clear()
  }, [])
  const BannerStack = <div className="of-notification-stack" role="region" aria-label="Thông báo Open File">
    {notices.map(notice => <NoticeCard key={notice.id} notice={notice} dismiss={dismiss}
      onError={onError} onCopySuccess={onCopySuccess}/>)}
  </div>
  return { BannerStack, hasError: notices.some(notice => notice.status === "error"), onError, onCopySuccess }
}
