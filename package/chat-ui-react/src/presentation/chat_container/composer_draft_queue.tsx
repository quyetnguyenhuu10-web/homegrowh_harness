import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { ChatQueuedDrafts } from "./types.contract.js";
import type { QueuedUserMessage } from "../presentation_contract.contract.js";
import { Icon } from "../icons.shared_leaf.js"
import { useLocale, translate } from "../../i18n/locale.shared_leaf.js"

/** The draft queue alone owns this clipped-label hover reveal. Keep its
 * measurement and observer in the same leaf as the rows that consume it. */
function OverflowRevealText({ text, className, title, onOverflowChange }: {
  text: string
  className: string
  title?: string
  onOverflowChange?: (overflowing: boolean) => void
}) {
  const viewportRef = useRef<HTMLSpanElement>(null)
  const contentRef = useRef<HTMLSpanElement>(null)
  const onOverflowChangeRef = useRef(onOverflowChange)
  onOverflowChangeRef.current = onOverflowChange

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!viewport || !content) return
    const measure = () => {
      const overflow = Math.max(0, content.scrollWidth - viewport.clientWidth)
      viewport.classList.toggle("is-overflowing", overflow > 1)
      viewport.style.setProperty("--composer-reveal-shift", `-${overflow}px`)
      viewport.style.setProperty("--composer-reveal-duration", `${Math.max(1200, overflow * 18)}ms`)
      onOverflowChangeRef.current?.(overflow > 1)
    }
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(viewport)
    resize.observe(content)
    return () => resize.disconnect()
  }, [text])

  return <span ref={viewportRef} className={`composer-reveal-text ${className}`} title={title}>
    <span ref={contentRef} className="composer-reveal-text__content">{text}</span>
  </span>
}

/** Stateless controls expose exact draft identities to the backend request buffer. */
export function ComposerDraftActions({ draft, disabled, submitting = false, onRemove, onConfirm, onDetail }: {
  draft: QueuedUserMessage
  disabled: boolean
  submitting?: boolean
  onRemove: (draftId: string) => void
  onConfirm: (draftId: string) => void
  onDetail?: (draftId: string) => void
}) {
  return <div className="composer-draft-queue__actions">
    <button type="button" className="composer-draft-queue__remove"
      aria-label={translate("queue.remove")} title={translate("queue.removeTitle")}
      disabled={disabled} onClick={() => onRemove(draft.id)}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 6h18M8 6V4h8v2M5 6l1 14h12l1-14M10 10v7m4-7v7"/>
      </svg>
    </button>
    <button type="button" className="composer-draft-queue__send"
      aria-label={translate(submitting ? "queue.submitting" : "queue.confirm")}
      title={translate(submitting ? "queue.submitting" : "queue.confirmTitle")}
      disabled={disabled} onClick={() => onConfirm(draft.id)}>
      {submitting ? <span className="composer-draft-queue__send-spinner" role="status"
        aria-label={translate("queue.submitting")}/> : <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 12h16m-7-7 7 7-7 7"/>
      </svg>}
    </button>
    {onDetail && <button type="button" className="composer-draft-queue__detail-action"
      aria-label={translate("queue.edit")} title={translate("queue.edit")}
      disabled={disabled} onClick={() => onDetail(draft.id)}><Icon name="pencil" size={15}/></button>}
  </div>
}

function ComposerDraftRow({ draft, pending, confirming, onRemove, onConfirm, onDetail }: {
  draft: QueuedUserMessage
  pending: boolean
  confirming: boolean
  onRemove: (draftId: string) => void
  onConfirm: (draftId: string) => void
  onDetail: (draftId: string) => void
}) {
  const { t } = useLocale()
  const submitting = draft.status === "submitting" || confirming
  return <div className="composer-draft-queue__item" data-draft-id={draft.id}
    data-status={submitting ? "submitting" : draft.status}>
    <div className="composer-draft-queue__content">
      <OverflowRevealText text={draft.text || t("queue.imageMessage")}
        className="composer-draft-queue__text"/>
    </div>
    <ComposerDraftActions draft={draft} disabled={submitting || pending}
      submitting={submitting} onRemove={onRemove} onConfirm={onConfirm} onDetail={onDetail}/>
  </div>
}

function ConfirmedDraftRow({ draft }: {
  draft: NonNullable<ChatQueuedDrafts["confirmed"]>[number]
}) {
  const { t } = useLocale()
  return <div className="composer-draft-queue__item composer-draft-queue__item--confirmed"
    data-draft-id={draft.id} data-status="confirmed">
    <div className="composer-draft-queue__content">
      <OverflowRevealText text={draft.text || t("queue.imageMessage")}
        className="composer-draft-queue__text"/>
      <span className="composer-draft-queue__status composer-draft-queue__status--confirmed"
        role="status"><Icon name="check" size={13}/> {t("queue.submitted")}</span>
    </div>
  </div>
}

/** The editor is a viewport-owned overlay; only its caller may update a queued draft. */
function ComposerDraftDetail({ draft, onClose, onSave }: {
  draft: QueuedUserMessage
  onClose: () => void
  onSave?: (text: string) => Promise<void>
}) {
  const { t } = useLocale()
  const closeRef = useRef<HTMLButtonElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [text, setText] = useState(draft.text)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const canSave = !!onSave && draft.status === "queued" && !!text.trim() && !saving
  const save = async () => {
    if (!onSave || !canSave) return
    setSaving(true)
    setFailed(false)
    // Use the live editor value as the last input event may not have committed
    // its controlled React state before a rapid Save click.
    try { await onSave(textareaRef.current?.value ?? text); onCloseRef.current() }
    catch { setFailed(true) } // Owner reports the original error through the normal banner.
    finally { setSaving(false) }
  }
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (onSave) textareaRef.current?.focus()
    else closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onCloseRef.current() }
      if (event.key === "Tab") {
        const dialog = closeRef.current?.closest("section")
        const focusable = [...(dialog?.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>(
          "button:not(:disabled), textarea:not(:disabled)") ?? [])]
        if (!focusable.length) return
        const first = focusable[0]!
        const last = focusable[focusable.length - 1]!
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault(); last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault(); first.focus()
        }
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      if (previous?.isConnected) previous.focus()
    }
  }, [])
  if (typeof document === "undefined") return null
  return createPortal(<div className="hh-chat-container composer-draft-detail-portal">
    <div className="composer-draft-detail__overlay" onClick={event => {
      if (event.currentTarget === event.target) onClose()
    }}>
      <section className="composer-draft-detail__dialog" role="dialog" aria-modal="true"
        aria-label={t(onSave ? "queue.edit" : "queue.details")}>
        <header className="composer-draft-detail__header">
          <strong>{t(onSave ? "queue.edit" : "queue.details")}</strong>
          <button ref={closeRef} type="button" aria-label={t("queue.closeDetail")}
            onClick={onClose}><Icon name="close" size={18}/></button>
        </header>
        {onSave ? <form className="composer-draft-detail__form" onSubmit={event => {
          event.preventDefault()
          void save()
        }}>
          <div className="composer-draft-detail__body">
            <textarea ref={textareaRef} className="composer-draft-detail__text composer-draft-detail__editor"
              aria-label={t("queue.editPrompt")} value={text}
              disabled={saving || draft.status !== "queued"}
              onChange={event => { setText(event.target.value); setFailed(false) }}/>
            {failed && <p role="alert">{t("queue.editFailed")}</p>}
          </div>
          <footer className="composer-draft-detail__footer">
            <button type="button" onClick={onClose}>{t("queue.cancelEdit")}</button>
            <button type="submit" disabled={!canSave}>
              {saving ? <span className="composer-draft-queue__send-spinner" role="status"
                aria-label={t("queue.saving")}/> : t("queue.saveEdit")}
            </button>
          </footer>
        </form> : <div className="composer-draft-detail__body">
          <div className="composer-draft-detail__text">{draft.text || t("queue.imageMessage")}</div>
        </div>}
      </section>
    </div>
  </div>, document.body)
}

/** Displays only backend-confirmed drafts. Clicks request changes from their owner. */
export function ComposerDraftQueue({ drafts, confirmed = [], onRemove, onConfirm, onEdit }: ChatQueuedDrafts) {
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const [confirming, setConfirming] = useState<ReadonlySet<string>>(() => new Set())
  const [detailId, setDetailId] = useState<string | null>(null)
  const detailDraft = drafts.find(draft => draft.id === detailId)
  const action = (draftId: string, command: (id: string) => void | Promise<void>, confirm = false) => {
    if (pending.has(draftId)) return
    setPending(current => new Set(current).add(draftId))
    if (confirm) setConfirming(current => new Set(current).add(draftId))
    Promise.resolve().then(() => command(draftId)).finally(() => {
      setPending(current => { const next = new Set(current); next.delete(draftId); return next })
      if (confirm) setConfirming(current => {
        const next = new Set(current); next.delete(draftId); return next
      })
    }).catch(() => { /* The request owner reports the original error. */ })
  }
  if (drafts.length === 0 && confirmed.length === 0) return null
  return <div className="composer-draft-queue" aria-label={translate("queue.title")}>
    {drafts.map(draft => <ComposerDraftRow key={draft.id} draft={draft}
      pending={pending.has(draft.id)}
      confirming={confirming.has(draft.id)}
      onDetail={setDetailId}
        onRemove={id => action(id, onRemove)} onConfirm={id => action(id, onConfirm, true)}/>
    )}
    {confirmed.filter(draft => !drafts.some(active => active.id === draft.id))
      .map(draft => <ConfirmedDraftRow key={draft.id} draft={draft}/>)}
    {detailDraft && <ComposerDraftDetail key={detailDraft.id} draft={detailDraft}
      onSave={onEdit ? text => Promise.resolve(onEdit(detailDraft.id, text)) : undefined}
      onClose={() => setDetailId(null)}/>}
  </div>
}
