/** Presentation only: the Desktop runtime owns the current conversation's loading lifecycle. */
const logoMask = 'url("./homegrowth_harness.svg")'
const arrows = [0, 1] as const

export function ConversationLoading({ failure = "" }: { failure?: string }) {
  return <div className="desktop-conversation-loading" role="status"
    aria-label={failure || "Đang tải hội thoại"}>
    <div className="desktop-conversation-loading__arrows" aria-hidden="true">
      {arrows.map(index => <span key={index} className="desktop-conversation-loading__arrow"
        style={{ WebkitMaskImage: logoMask, maskImage: logoMask }}/>) }
    </div>
    {failure && <span className="desktop-conversation-loading__error">{failure}</span>}
  </div>
}
