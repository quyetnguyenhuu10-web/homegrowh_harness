// Private conversation header renderer reused by public SDK and container owner.
import { useLayoutEffect, useRef } from "react"
import { Icon } from "../icons.shared_leaf.js"
import { useNavigationVisible } from "../navigation/navigation_visibility.shared_leaf.js"

/** Independent, presentation-only header exported by the Chat UI SDK.
 * ChatContainer may omit it completely when Host tabs own the conversation
 * title, while standalone SDK consumers can render this component themselves.
 * Neither the title nor any navigation state belongs to the transcript. */
export type ChatConversationHeaderProps = {
  title: string
  newChatLabel: string
  onNewConversation?: () => void
  hostOverviewAnchor?: boolean
  mountOverviewAction?: (slotId: string) => (() => void)
}

function ConversationHeaderTitle({ title }: { title: string }) {
  const viewport = useRef<HTMLHeadingElement>(null)
  const text = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const heading = viewport.current, content = text.current
    if (!heading || !content) return
    const measure = () => {
      if (heading.clientWidth <= 0) return
      const hidden = Math.max(0, Math.ceil(content.scrollWidth - heading.clientWidth))
      heading.classList.toggle("is-overflowing", hidden > 0)
      if (hidden > 0) {
        heading.style.setProperty("--chat-header-title-shift", `${-hidden}px`)
        heading.style.setProperty("--chat-header-title-duration", `${Math.max(1, Math.round(hidden / 36 * 1000))}ms`)
      } else {
        heading.style.removeProperty("--chat-header-title-shift")
        heading.style.removeProperty("--chat-header-title-duration")
      }
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(heading)
    observer.observe(content)
    return () => observer.disconnect()
  }, [title])
  return <h1 ref={viewport} className="chat-header__title" title={title}>
    <span ref={text} className="chat-header__title-text">{title}</span>
  </h1>
}

export function ChatConversationHeader({
  title, newChatLabel, onNewConversation, hostOverviewAnchor, mountOverviewAction,
}: ChatConversationHeaderProps) {
  const navigationVisible = useNavigationVisible()
  const overviewAnchor = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (hostOverviewAnchor && overviewAnchor.current && mountOverviewAction)
      return mountOverviewAction(overviewAnchor.current.id)
  }, [hostOverviewAnchor, mountOverviewAction])
  return <header className="chat-header">
    {onNewConversation && <button className="chat-header__new-chat" type="button"
      title={newChatLabel} aria-label={newChatLabel}
      style={{ display: navigationVisible ? "none" : "grid" }}
      onClick={onNewConversation}>
      <Icon name="square-pen" size={18}/>
    </button>}
    <ConversationHeaderTitle title={title}/>
    {hostOverviewAnchor && <div className="chat-header__layout-actions">
      <span id="hh-host-overview-anchor" data-host-overview-anchor="" ref={overviewAnchor}/>
    </div>}
  </header>
}
