import { useState } from "react"
import { Icon } from "../icons.js"
import "./thinking.css"

function Thinking({ content, seconds }: { content: string; seconds?: number }) {
  const [expanded, setExpanded] = useState(true)
  return <div className="chat-thinking" data-expanded={expanded}>
    <button type="button" className="chat-thinking__summary" aria-expanded={expanded}
      onClick={() => setExpanded((value) => !value)}>
      <Icon name="chevron" size={14} className="iicon-chat-thinking-toggle-chevron"/>
      <span className="chat-thinking__title">{seconds === undefined ? "Thinking" : `Thinking for ${seconds}s`}</span>
    </button>
    {expanded && !!content && <div className="chat-thinking__content"><div className="chat-thinking__body">{content}</div></div>}
  </div>
}

/** Same entry point as TUI: thinking(content, seconds). */
export function thinking(content: string, seconds?: number) {
  return <Thinking content={content} seconds={seconds}/>
}
