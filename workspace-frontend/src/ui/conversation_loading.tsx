/** Presentation only: the Desktop runtime owns the current conversation's loading lifecycle. */
const logoMask = 'url("./homegrowth_harness.svg")'
const arrows = [0, 1] as const

export function ConversationLoading({ failure = "", onRetry }: { failure?: string; onRetry?: () => void }) {
  if (failure) return <div className="desktop-conversation-loading" role="alert">
    <span className="desktop-conversation-loading__error">{failure}</span>
    {onRetry && <button type="button" onClick={onRetry}>Thử lại</button>}
  </div>
  return <div className="desktop-conversation-loading" role="status"
    aria-label={failure || "Đang tải hội thoại"}>
    <div className="desktop-conversation-loading__arrows" aria-hidden="true">
      {arrows.map(index => <span key={index} className="desktop-conversation-loading__arrow"
        style={{ WebkitMaskImage: logoMask, maskImage: logoMask }}/>) }
    </div>
  </div>
}
