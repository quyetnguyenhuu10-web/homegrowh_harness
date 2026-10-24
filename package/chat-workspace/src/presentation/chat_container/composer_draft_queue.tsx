import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { ChatQueuedDrafts } from "./types.js"
import type { QueuedUserMessage } from "../../protocol.public.js"
import { Icon } from "../icons.js"
import { OverflowRevealText } from "./overflow_reveal_text.js"

/** Stateless controls expose exact draft identities to the backend request buffer. */
export function ComposerDraftActions({ draft, disabled, onRemove, onConfirm }: {
  draft: QueuedUserMessage
  disabled: boolean
  onRemove: (draftId: string) => void
  onConfirm: (draftId: string) => void
}) {
  return <div className="composer-draft-queue__actions">
    <button type="button" aria-label="Xóa tin nhắn khỏi hàng đợi" title="Xóa khỏi hàng đợi"
      disabled={disabled} onClick={() => onRemove(draft.id)}><Icon name="close" size={15}/></button>
    <button type="button" aria-label="Xác nhận gửi tin nhắn vào phiên" title="Xác nhận gửi vào phiên"
      disabled={disabled} onClick={() => onConfirm(draft.id)}><Icon name="check" size={15}/></button>
  </div>
}

function ComposerDraftRow({ draft, pending, onRemove, onConfirm, onDetail }: {
  draft: QueuedUserMessage
  pending: boolean
  onRemove: (draftId: string) => void
  onConfirm: (draftId: string) => void
  onDetail: (draftId: string) => void
}) {
  const [clipped, setClipped] = useState(false)
  // Newlines are intentionally flattened in the preview, but still need a
  // detail affordance so no lines of the original message become unreachable.
  const hasMore = clipped || draft.text.includes("\n")
  return <div className="composer-draft-queue__item" data-draft-id={draft.id}
    data-status={draft.status}>
    <div className="composer-draft-queue__content">
      <OverflowRevealText text={draft.text || "Tin nhắn có ảnh"}
        className="composer-draft-queue__text" onOverflowChange={setClipped}/>
      {hasMore && <button type="button" className="composer-draft-queue__detail"
        aria-label="Xem chi tiết tin nhắn chờ" aria-haspopup="dialog"
        onClick={() => onDetail(draft.id)}>Xem chi tiết</button>}
      {draft.images?.length ? <span className="composer-draft-queue__images">{draft.images.length} ảnh</span> : null}
      {draft.status === "submitting" &&
        <span className="composer-draft-queue__status">Đang gửi vào phiên</span>}
    </div>
    <ComposerDraftActions draft={draft} disabled={draft.status !== "queued" || pending}
      onRemove={onRemove} onConfirm={onConfirm}/>
  </div>
}

/** The detail surface is a viewport-owned overlay, not another scroll row. */
function ComposerDraftDetail({ draft, onClose }: {
  draft: QueuedUserMessage
  onClose: () => void
}) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onCloseRef.current() }
      // Only the close control is focusable within this read-only dialog.
      // Keep keyboard navigation inside the modal until it is dismissed.
      if (event.key === "Tab") { event.preventDefault(); closeRef.current?.focus() }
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
        aria-label="Chi tiết tin nhắn chờ">
        <header className="composer-draft-detail__header">
          <strong>Chi tiết tin nhắn chờ</strong>
          <button ref={closeRef} type="button" aria-label="Đóng chi tiết tin nhắn"
            onClick={onClose}><Icon name="close" size={18}/></button>
        </header>
        <div className="composer-draft-detail__body">
          <div className="composer-draft-detail__text">{draft.text || "Tin nhắn có ảnh"}</div>
          {draft.images?.length ? <p className="composer-draft-detail__images">
            {draft.images.length} ảnh đính kèm
          </p> : null}
        </div>
      </section>
    </div>
  </div>, document.body)
}

/** Displays only backend-confirmed drafts. Clicks request changes from their owner. */
export function ComposerDraftQueue({ drafts, onRemove, onConfirm }: ChatQueuedDrafts) {
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const [detailId, setDetailId] = useState<string | null>(null)
  const detailDraft = drafts.find(draft => draft.id === detailId)
  const action = (draftId: string, command: (id: string) => void | Promise<void>) => {
    if (pending.has(draftId)) return
    setPending(current => new Set(current).add(draftId))
    Promise.resolve().then(() => command(draftId)).finally(() => {
      setPending(current => { const next = new Set(current); next.delete(draftId); return next })
    }).catch(() => { /* The request owner reports the original error. */ })
  }
  if (drafts.length === 0) return null
  return <div className="composer-draft-queue" aria-label="Hàng đợi tin nhắn">
    {drafts.map(draft => <ComposerDraftRow key={draft.id} draft={draft}
      pending={pending.has(draft.id)}
      onDetail={setDetailId}
        onRemove={id => action(id, onRemove)} onConfirm={id => action(id, onConfirm)}/>
    )}
    {detailDraft && <ComposerDraftDetail key={detailDraft.id} draft={detailDraft}
      onClose={() => setDetailId(null)}/>}
  </div>
}
