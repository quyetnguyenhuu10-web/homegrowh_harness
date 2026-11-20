import { useEffect, useRef, useState } from "react"
import { Icon } from "../icons.shared_leaf.js"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import type { FileChangesRow } from "../presentation_contract.contract.js";
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet side effect owned by this component
import "./file_changes.css"

function UndoIcon() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>
  </svg>
}
function InfoIcon() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5h.01"/>
  </svg>
}
function ChevronIcon({ up = false }: { up?: boolean }) {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={up ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"}/>
  </svg>
}
/** Session edit_file counts: + new_content lines, - old_content lines. */
function ChangeCounts({ additions, deletions, header }: {
  additions: number; deletions: number; header?: boolean
}) {
  const { locale } = useLocale()
  const newLabel = locale === "vi" ? "Số dòng new_content" : "Lines in new_content"
  const oldLabel = locale === "vi" ? "Số dòng old_content" : "Lines in old_content"
  return <span className={header ? "file-change-totals" : "file-change-counts"}>
    <span title={newLabel} aria-label={`${newLabel}: ${additions}`}>+{additions}</span>
    <span title={oldLabel} aria-label={`${oldLabel}: ${deletions}`}>-{deletions}</span>
  </span>
}
function FileChangePath({ path }: { path: string }) {
  const boundary = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1
  return <span className="file-change-path" title={path}>
    {boundary > 0 && <span className="file-change-directory">{path.slice(0, boundary)}</span>}
    <span className="file-change-filename">{path.slice(boundary)}</span>
  </span>
}
function FileUndoHistory({ path, history }: {
  path: string; history: FileChangesRow["undo"]["history"]
}) {
  const { t, locale } = useLocale()
  const [pinned, setPinned] = useState(false)
  const anchor = useRef<HTMLSpanElement>(null)
  const failed = history.some(entry => !entry.ok)
  useEffect(() => {
    if (!pinned) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setPinned(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPinned(false)
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape)
    }
  }, [pinned])
  return <span ref={anchor} className={`file-change-indicator ${history.length ? failed ? "is-error" : "is-success" : "is-empty"} ${pinned ? "is-open" : ""}`}>
    <button type="button" className="file-change-info-button"
      aria-label={`${t("diff.history")}: ${path}`} aria-expanded={pinned}
      onClick={() => setPinned(open => !open)}>
      <InfoIcon/>
    </button>
    <span className="file-change-popover" role="tooltip">
      <strong className="file-change-popover-title">{t("diff.history")}</strong>
      <span className="file-change-popover-path">{path}</span>
      {history.length === 0 ? <span className="file-change-popover-empty">{t("diff.noHistory")}</span>
        : history.map((entry, index) => <span className="file-change-attempt" key={index}>
          <span className={`file-change-attempt-title ${entry.ok ? "is-success" : "is-error"}`}>
            <InfoIcon/>
            <strong>{entry.ok ? t("diff.success") : t("diff.failed")}</strong>
            <time dateTime={new Date(entry.at).toISOString()}>
              {new Date(entry.at).toLocaleString(locale === "vi" ? "vi-VN" : "en-US")}
            </time>
          </span>
          <pre>{JSON.stringify(entry, null, 2)}</pre>
        </span>)}
    </span>
  </span>
}
export function FileUndoHistoryBody({ item, selectedAttemptId, onSelectAttempt }: {
  item: FileChangesRow; selectedAttemptId: string | null; onSelectAttempt(id: string): void
}) {
  const { t } = useLocale()
  const attempts = item.undo.attempts ?? []
  const selectedAttempt = attempts.find(attempt => attempt.id === selectedAttemptId) ?? attempts.at(-1)
  return <div className="file-change-history-body">
    {attempts.length > 0 ? <>
      <div className="file-change-tabs" role="tablist" aria-label={t("diff.history")}>
        {attempts.map((attempt, index) => <button key={attempt.id} type="button" role="tab"
          aria-selected={attempt.id === selectedAttempt?.id}
          className={`file-change-tab${attempt.id === selectedAttempt?.id ? " is-active" : ""}`}
          onClick={() => onSelectAttempt(attempt.id)}>
          {t("diff.attempt", { count: index + 1 })}
        </button>)}
      </div>
      {selectedAttempt && <div className="file-change-attempt-files" role="tabpanel">
        {item.files.filter(file => selectedAttempt.results.some(result => result.path === file.path))
          .map(file => {
            const history = selectedAttempt.results.filter(result => result.path === file.path)
            return <div className="file-change-line" key={file.path}>
              <FileChangePath path={file.path}/>
              <FileUndoHistory path={file.path} history={history}/>
            </div>
          })}
        {selectedAttempt.status === "running" && <div className="file-change-history-waiting">{t("diff.undoing")}</div>}
      </div>}
    </> : <div className="file-change-history-empty">{t("diff.noHistory")}</div>}
  </div>
}
export function FileChanges({ item, onUndo }: {
  item: FileChangesRow; onUndo?: (conversationId: string, sendId: string) => Promise<void>
}) {
  const { t } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const attempts = item.undo.attempts ?? []
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null)
  const [requested, setRequested] = useState(false)
  const [requestError, setRequestError] = useState<string | null>(null)
  const running = item.undo.status === "running" || item.undo.status === "settled"
  // In-flight HTTP acknowledgment is not native completion. Remain locked
  // until an authoritative finished row is delivered through the buffer.
  const locked = requested || running
  useEffect(() => {
    if (item.undo.status === "completed") setRequested(false)
  }, [item.undo.status])
  useEffect(() => { if (attempts.length) setSelectedAttemptId(attempts.at(-1)!.id) }, [attempts.length])
  const rows = expanded ? item.files : item.files.slice(0, 3)
  const left = item.files.length - rows.length
  // The header summarizes exactly the same per-file content-line figures
  // displayed below it, including files hidden by the collapsed list.
  const totals = item.files.reduce((count, file) => ({
    additions: count.additions + file.additions,
    deletions: count.deletions + file.deletions,
  }), { additions: 0, deletions: 0 })
  const undo = () => {
    if (locked || !onUndo || item.undo.remaining === 0) return
    setRequested(true)
    setRequestError(null)
    void onUndo(item.conversationId, item.sendId).catch(cause => {
      const message = cause instanceof Error ? cause.message
        : typeof cause === "object" && cause && "message" in cause
          ? String(cause.message) : String(cause)
      setRequestError(message)
      if (typeof cause === "object" && cause && "source" in cause && cause.source === "chat_workspace"
        && "operation" in cause && cause.operation === "file_undo" && "type" in cause
        && ["state_error", "validation_error", "permission_error", "storage_error", "filesystem_error"].includes(String(cause.type)))
        setRequested(false)
      // A failed HTTP exchange cannot establish that native execution stopped.
      // Do not unlock on an ambiguous transport error.
    })
  }
  return <div className="file-change-card">
    <div className="file-change-header">
      <div className="file-change-mark"><Icon name="diff" size={20}/></div>
      <div className="file-change-heading">
        <strong>{t("diff.edited", { count: item.files.length })}</strong>
        <ChangeCounts {...totals} header/>
      </div>
      <div className="file-change-actions">
        <button type="button" disabled={locked || item.undo.remaining === 0 || !onUndo}
          onClick={undo} title={t("diff.undo")} className="file-change-undo">
          {locked ? t("diff.undoing") : t("diff.undo")} <UndoIcon/>
        </button>
        <button type="button" onClick={() => setHistoryOpen(value => !value)}
          aria-pressed={historyOpen} className="file-change-history-toggle">{t("diff.history")}</button>
      </div>
    </div>
    {!historyOpen ? <div className="file-change-list">
      {rows.map(file => {
        return <div className="file-change-line" key={file.path}>
          <FileChangePath path={file.path}/>
          <ChangeCounts additions={file.additions} deletions={file.deletions}/>
        </div>
      })}
    </div> : <FileUndoHistoryBody item={item} selectedAttemptId={selectedAttemptId}
      onSelectAttempt={setSelectedAttemptId}/>}
    {!historyOpen && left > 0 && <button type="button" disabled={locked} className="file-change-more"
      onClick={() => setExpanded(true)}>{t("diff.showMore", { count: left })} <ChevronIcon/></button>}
    {!historyOpen && expanded && item.files.length > 3 && <button type="button" disabled={locked} className="file-change-more"
      onClick={() => setExpanded(false)}>{t("diff.showLess")} <ChevronIcon up/></button>}
    {requestError && <div className="file-change-request-error" role="alert">{requestError}</div>}
  </div>
}
