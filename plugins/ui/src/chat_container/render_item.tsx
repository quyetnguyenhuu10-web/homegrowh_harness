import type { ChatRenderItem } from "./types.js"
import { renderTool } from "../tool_renderer.js"
import { thinking } from "../status_response/thinking.js"
import { renderMarkdown } from "./markdown.js"

/** Mirrors the TUI's discriminated renderChatItem dispatcher. */
export function renderChatItem(item: ChatRenderItem) {
  switch (item.type) {
    case "user":
      return <div className="message user"><span className="user-avatar">U</span><div className="user-bubble">{item.content}</div></div>
    case "tool":
      return renderTool(item.name, item.payload)
    case "thinking":
      return thinking(item.content, item.seconds)
    case "reply":
      return <div className="message assistant"><div className="assistant-mark">✳</div>{renderMarkdown(item.content)}</div>
  }
}
