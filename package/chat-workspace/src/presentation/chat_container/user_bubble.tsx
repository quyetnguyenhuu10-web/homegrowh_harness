import { useLayoutEffect, useRef, useState } from "react"

/** One user message owns its own disclosure and nested scroll state.
 * Measure the rendered lines, not newline count: wrapped text must also count. */
export function UserBubble({ content }: { content: string }) {
  const textRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [overEightLines, setOverEightLines] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const collapsed = overEightLines && !expanded

  useLayoutEffect(() => {
    const text = textRef.current
    if (!text) return undefined
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight)
      if (!Number.isFinite(lineHeight) || lineHeight <= 0) return
      const overflow = text.getBoundingClientRect().height > lineHeight * 8 + 0.5
      setOverEightLines(previous => previous === overflow ? previous : overflow)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(text)
    return () => observer.disconnect()
  }, [content])

  return <div className="user-bubble">
    <div ref={scrollRef} className="user-bubble__content" data-collapsed={collapsed}
      tabIndex={collapsed ? 0 : undefined}
      aria-label={collapsed ? "Nội dung tin nhắn, có thể cuộn" : undefined}>
      <div className="user-bubble__text" ref={textRef}>{content}</div>
    </div>
    {overEightLines && <div className="user-bubble__actions">
      <button type="button" className="user-bubble__toggle"
        aria-expanded={expanded} onClick={() => {
          if (expanded && scrollRef.current) scrollRef.current.scrollTop = 0
          setExpanded(value => !value)
        }}>{expanded ? "Thu gọn" : "Xem thêm"}</button>
    </div>}
  </div>
}
