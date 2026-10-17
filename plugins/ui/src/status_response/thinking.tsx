import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Icon } from "../icons.js"
import type { ChatRenderItem } from "../chat_container/types.js"
import { createTokenStreamHeight } from "../chat_container/token_stream_height.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundled presentation stylesheet
import "./thinking.css"

function Thinking({ content, seconds, running, tokenStream }: { content: string; seconds?: number; running: boolean;
  tokenStream?: { ownerId: string; frame: number } }) {
  const [expanded, setExpanded] = useState(true)
  const body = useRef<HTMLDivElement>(null)
  const height = useRef<ReturnType<typeof createTokenStreamHeight> | null>(null)
  useLayoutEffect(() => {
    if (!expanded || !body.current) { height.current = null; return }
    height.current ??= createTokenStreamHeight(body.current)
    height.current.capture(tokenStream)
  }, [expanded, tokenStream?.ownerId, tokenStream?.frame])
  const label = running ? `Thinking (${seconds ?? 0}s)`
    : seconds === undefined ? "Thought" : `Thought for ${seconds}s`
  return <section className="chat-thinking" data-status={running ? "running" : "completed"}>
    <button type="button" className="chat-thinking__summary"
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span className="chat-thinking__title">{label}</span>
      <Icon name="chevron" size={14} className={`chat-thinking__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && content && <div ref={body} className="chat-thinking__content">{content}</div>}
  </section>
}

/** Standalone thinking renderer, for completed/restored items without a handle. */
export function thinking(content: string, seconds?: number) {
  return <Thinking content={content} seconds={seconds} running={false}/>
}

/** The mounted row owns its timer; the buffer only receives content and lifecycle updates. */
export function ThinkingRow({ item }: { item: Extract<ChatRenderItem, { type: "thinking" }> }) {
  const running = item.lifecycle?.status === "running"
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return undefined
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(interval)
  }, [running])

  const lifecycle = item.lifecycle
  const seconds = lifecycle
    ? Math.max(0, Math.floor(((running ? now : lifecycle.finishedAtMs ?? lifecycle.startedAtMs)
      - lifecycle.startedAtMs) / 1000))
    : item.seconds
  return <Thinking content={item.content} seconds={seconds} running={running} tokenStream={item.tokenStream}/>
}
