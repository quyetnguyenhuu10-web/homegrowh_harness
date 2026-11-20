import { useLayoutEffect, useRef } from "react"

/** Same overflow-only fade and 36px/s hover reveal as Host Right Panel tabs.
 * The viewport, not the text, shrinks next to activity/action controls. */
export function ConversationTitle({ title, menu = false }: { title: string; menu?: boolean }) {
  const viewportRef = useRef<HTMLSpanElement>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const viewport = viewportRef.current, text = textRef.current
    if (!viewport || !text) return
    const measure = () => {
      if (viewport.clientWidth <= 0) return
      const hidden = Math.max(0, Math.ceil(text.scrollWidth - viewport.clientWidth))
      viewport.classList.toggle("is-overflowing", hidden > 0)
      if (hidden > 0) {
        viewport.style.setProperty("--left-panel-conversation-title-shift", `${-hidden}px`)
        viewport.style.setProperty("--left-panel-conversation-title-duration",
          `${Math.max(1, Math.round(hidden / 36 * 1000))}ms`)
      } else {
        viewport.style.removeProperty("--left-panel-conversation-title-shift")
        viewport.style.removeProperty("--left-panel-conversation-title-duration")
      }
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(text)
    return () => observer.disconnect()
  }, [title])
  return <span ref={viewportRef}
    className={`left-panel__conversation-title-viewport${menu ? " left-panel__conversation-title" : ""}`}>
    <span ref={textRef} className="left-panel__conversation-title-text">{title}</span>
  </span>
}
