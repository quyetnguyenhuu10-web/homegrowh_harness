import { useLayoutEffect, useRef, type ReactNode } from "react"

/** Chat Workspace retains its small primary chrome in the Host renderer so
 * the real Host Overview button and popup remain in the same DOM tree. */
export function NativePrimaryChatShell({ title, newChatLabel, newChatIcon, onNewConversation,
  mountOverviewAction, slotId }: {
  title: string
  newChatLabel: string
  newChatIcon: ReactNode
  onNewConversation(): void
  mountOverviewAction?: (slotId: string) => () => void
  slotId: string
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const headingText = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const viewport = heading.current, text = headingText.current
    if (!viewport || !text) return
    const measure = () => {
      if (viewport.clientWidth <= 0) return
      const hidden = Math.max(0, Math.ceil(text.scrollWidth - viewport.clientWidth))
      viewport.classList.toggle("is-overflowing", hidden > 0)
      if (hidden) {
        viewport.style.setProperty("--chat-header-title-shift", `${-hidden}px`)
        viewport.style.setProperty("--chat-header-title-duration", `${Math.max(1, Math.round(hidden / 36 * 1000))}ms`)
      } else {
        viewport.style.removeProperty("--chat-header-title-shift")
        viewport.style.removeProperty("--chat-header-title-duration")
      }
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(text)
    return () => observer.disconnect()
  }, [title])
  useLayoutEffect(() => mountOverviewAction?.("hh-host-overview-anchor"), [mountOverviewAction])
  return <div className="hh-chat-container hh-chat-native-shell">
    <header className="chat-header">
      <button className="chat-header__new-chat" type="button" title={newChatLabel}
        aria-label={newChatLabel} onClick={onNewConversation}>
        {newChatIcon}
      </button>
      <h1 ref={heading} className="chat-header__title" title={title}>
        <span ref={headingText} className="chat-header__title-text">{title}</span>
      </h1>
      <div className="chat-header__layout-actions">
        <span id="hh-host-overview-anchor" data-host-overview-anchor=""/>
      </div>
    </header>
    {/* The Host measures this empty slot for its native WebContentsView. */}
    <div className="hh-chat-native-content" id={slotId}/>
  </div>
}
