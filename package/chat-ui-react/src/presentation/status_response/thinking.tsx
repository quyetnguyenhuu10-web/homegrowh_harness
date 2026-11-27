import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Icon } from "../icons.shared_leaf.js"
import type { ChatRenderItem } from "../chat_container/types.contract.js";
import { runningSweepPlaybackRate, finishSweepPlaybackRate, remainingSweepMs } from "../chat_container/sweep_velocity.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundled presentation stylesheet
import "./thinking.css"
// oxlint-disable-next-line import/no-unassigned-import -- thinking stays plain text; FlowToken supplies only the fade keyframes
import "flowtoken/dist/styles.css"

type ThinkingFragment = { frame: number; text: string; born: number }
type ThinkingTextState = { owner: string | null; content: string; settled: string; recent: ThinkingFragment[] }
const fadeMs = 400

/** Fade only appended plain-text reasoning fragments; no second Markdown parser. */
function ThinkingText({ content, tokenStream, running }: { content: string;
  tokenStream?: { ownerId: string; frame: number }; running: boolean }) {
  const owner = running ? tokenStream?.ownerId ?? null : null
  const [state, setState] = useState<ThinkingTextState>(() => owner
    ? { owner, content, settled: "", recent: [{ frame: tokenStream!.frame, text: content, born: Date.now() }] }
    : { owner: null, content, settled: content, recent: [] })
  // Derive the visible text in the same commit as the token frame. A second
  // layout-effect commit would detach its geometry from that frame receipt.
  if (state.owner !== owner || state.content !== content) {
    setState(previous => {
      if (!owner) return previous.owner === null && previous.content === content ? previous
        : { owner: null, content, settled: content, recent: [] }
      const now = Date.now()
      if (previous.owner !== owner || !content.startsWith(previous.content))
        return { owner, content, settled: "", recent: [{ frame: tokenStream!.frame, text: content, born: now }] }
      if (content === previous.content) return previous
      const expired = previous.recent.filter(fragment => now - fragment.born >= fadeMs)
      const recent = previous.recent.filter(fragment => now - fragment.born < fadeMs)
      return { owner, content, settled: previous.settled + expired.map(fragment => fragment.text).join(""),
        recent: [...recent, { frame: tokenStream!.frame, text: content.slice(previous.content.length), born: now }] }
    })
  }
  useEffect(() => {
    if (!state.recent.length) return undefined
    const timer = setTimeout(() => setState(previous => {
      const now = Date.now()
      const expired = previous.recent.filter(fragment => now - fragment.born >= fadeMs)
      if (!expired.length) return previous
      return { ...previous, settled: previous.settled + expired.map(fragment => fragment.text).join(""),
        recent: previous.recent.filter(fragment => now - fragment.born < fadeMs) }
    }), Math.max(1, fadeMs - (Date.now() - state.recent[0]!.born) + 1))
    return () => clearTimeout(timer)
  }, [state])
  return <>{state.settled}{state.recent.map(fragment =>
    <span className="chat-thinking__token-fade" key={`${owner}:${fragment.frame}`}>{fragment.text}</span>)}</>
}

function Thinking({ content, seconds, running, tokenStream, unconfirmed = false }: { content: string; seconds?: number; running: boolean; unconfirmed?: boolean;
  tokenStream?: { ownerId: string; frame: number } }) {
  const [expanded, setExpanded] = useState(true)
  const [sweepVisible, setSweepVisible] = useState(running)
  const sweepRoot = useRef<HTMLElement>(null)
  const wasRunning = useRef(running)
  useLayoutEffect(() => {
    if (unconfirmed) { wasRunning.current = false; setSweepVisible(false); return undefined }
    const root = sweepRoot.current
    const title = root?.querySelector<HTMLElement>(".chat-thinking__title")
    const animation = title?.getAnimations?.().find((entry): entry is CSSAnimation =>
      typeof CSSAnimation !== "undefined" && entry instanceof CSSAnimation
        && entry.animationName === "tool-heading-sweep")
    const duration = animation?.effect?.getComputedTiming().duration
    const width = title?.getBoundingClientRect().width ?? 0
    const cssBand = title ? Number.parseFloat(getComputedStyle(title).getPropertyValue("--tool-sweep-band")) : NaN
    const band = Number.isFinite(cssBand) && cssBand > 0 ? cssBand : 140
    const geometry = { width, band, durationMs: typeof duration === "number" ? duration : 0, visibleFraction: 1 }
    if (running) {
      wasRunning.current = true
      if (!sweepVisible) setSweepVisible(true)
      if (animation && width > 0) animation.updatePlaybackRate(runningSweepPlaybackRate(geometry))
      return undefined
    }
    if (!wasRunning.current) return undefined
    wasRunning.current = false
    if (!root || !animation || typeof animation.currentTime !== "number" || width <= 0) {
      setSweepVisible(false)
      return undefined
    }
    const speed = finishSweepPlaybackRate(geometry)
    const remainingMs = remainingSweepMs(animation.currentTime, geometry.durationMs, 1, speed)
    const endSweep = () => setSweepVisible(false)
    const onIteration = (event: AnimationEvent) => {
      if (event.animationName === "tool-heading-sweep") endSweep()
    }
    root.addEventListener("animationiteration", onIteration)
    animation.updatePlaybackRate(speed)
    const fallback = setTimeout(endSweep, remainingMs + 40)
    return () => {
      clearTimeout(fallback)
      root.removeEventListener("animationiteration", onIteration)
    }
  }, [running, sweepVisible, unconfirmed])
  const label = running && unconfirmed ? "Thinking — unconfirmed" : running ? `Thinking (${seconds ?? 0}s)`
    : seconds === undefined ? "Thought" : `Thought for ${seconds}s`
  return <section ref={sweepRoot} className="chat-thinking tool-sweep" data-status={running ? "running" : "completed"}
    data-tool-sweep={sweepVisible && !unconfirmed ? "active" : undefined}>
    <button type="button" className="chat-thinking__summary"
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span className="chat-thinking__title">{label}</span>
      <Icon name="chevron" size={14} className={`chat-thinking__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {content && <div className="chat-thinking__content" hidden={!expanded}>
      <ThinkingText content={content} tokenStream={tokenStream} running={running && !unconfirmed}/>
    </div>}
  </section>
}

/** Standalone thinking renderer, for completed/restored items without a handle. */
export function thinking(content: string, seconds?: number) {
  return <Thinking content={content} seconds={seconds} running={false}/>
}

/** The mounted row owns its timer; the buffer only receives content and lifecycle updates. */
export function ThinkingRow({ item, unconfirmed = false }: { item: Extract<ChatRenderItem, { type: "thinking" }>; unconfirmed?: boolean }) {
  const running = item.lifecycle?.status === "running"
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || unconfirmed) return undefined
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(interval)
  }, [running, unconfirmed])

  const lifecycle = item.lifecycle
  const seconds = lifecycle
    ? Math.max(0, Math.floor(((running ? now : lifecycle.finishedAtMs ?? lifecycle.startedAtMs)
      - lifecycle.startedAtMs) / 1000))
    : item.seconds
  return <Thinking content={item.content} seconds={seconds} running={running} tokenStream={item.tokenStream} unconfirmed={running && unconfirmed}/>
}
