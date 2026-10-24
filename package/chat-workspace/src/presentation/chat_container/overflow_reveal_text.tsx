import { useLayoutEffect, useRef } from "react"

/** Project-conversation-style fade and hover reveal, only when the label is clipped. */
export function OverflowRevealText({ text, className, title, onOverflowChange }: {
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
