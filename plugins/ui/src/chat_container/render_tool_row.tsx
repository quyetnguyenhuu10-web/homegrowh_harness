import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ChatRenderItem, TerminalRequestBuffer } from "./types.js"
import { renderTool } from "../tool_renderer.public.js"
import {
  finishSweepPlaybackRate, remainingSweepMs, type SweepGeometry,
} from "./sweep_velocity.js"

type ToolItem = Extract<ChatRenderItem, { type: "tool" }>

const animatedHeading = [
  ".tool-heading__primary", ".read-tool__heading", ".edit-tool__heading",
  ".write-tool__heading", ".shell-tool__heading",
].join(", ")

function sweepGeometry(root: HTMLElement, animation: CSSAnimation): {
  target: HTMLElement; values: SweepGeometry
} | null {
  const kind = animation.animationName
  const selector = kind === "compaction-title-scan" ? ".compaction-tool__title"
    : kind === "cancel-text-scan" ? ".cancel-tool__text" : animatedHeading
  const target = root.querySelector<HTMLElement>(selector)
  const duration = animation.effect?.getComputedTiming().duration
  if (!target || typeof duration !== "number" || duration <= 0) return null
  const width = target.getBoundingClientRect().width
  if (!Number.isFinite(width) || width <= 0) return null
  const bandProperty = kind === "compaction-title-scan"
    ? "--compaction-scan-width" : "--tool-sweep-band"
  const declared = Number.parseFloat(getComputedStyle(target).getPropertyValue(bandProperty))
  const band = Number.isFinite(declared) && declared > 0 ? declared
    : kind === "compaction-title-scan" ? 168 : kind === "cancel-text-scan" ? 0 : 140
  return {
    target,
    values: {
      width, band, durationMs: duration,
      visibleFraction: kind === "tool-heading-sweep" ? 0.76 : 1,
      // Cancel animates a background sized to 220% of the text width.
      distanceScale: kind === "cancel-text-scan" ? 5.28 : 1,
    },
  }
}

/** The clock is owned by the mounted row, never by the buffer or a global timer. */
export function RenderToolRow({ item, terminalRequestBuffer }: { item: ToolItem; terminalRequestBuffer?: TerminalRequestBuffer }) {
  const summaryRunning = item.name === "summary"
    && (item.payload.status === "running" || item.payload.status === "runing")
  const running = item.lifecycle?.status === "running" || (item.lifecycle === undefined && summaryRunning)
  const [sweepVisible, setSweepVisible] = useState(running)
  const sweepRoot = useRef<HTMLDivElement>(null)
  const wasRunning = useRef(running)
  useLayoutEffect(() => {
    if (running) {
      wasRunning.current = true
      if (!sweepVisible) setSweepVisible(true)
      // While running, preserve the original CSS animation (3s / normal
      // playback). Only the completion transition uses measured length.
      return undefined
    }
    if (!wasRunning.current) return undefined
    wasRunning.current = false
    const root = sweepRoot.current
    const animation = root?.getAnimations({ subtree: true }).find((entry): entry is CSSAnimation =>
      entry instanceof CSSAnimation && [
        "tool-heading-sweep", "compaction-title-scan", "cancel-text-scan",
      ].includes(entry.animationName))
    if (!animation || typeof animation.currentTime !== "number") {
      setSweepVisible(false)
      return undefined
    }
    const geometry = root ? sweepGeometry(root, animation) : null
    if (!geometry) {
      setSweepVisible(false)
      return undefined
    }
    // Do not restart at completion: accelerate the same moving gradient and
    // clear it only once its remaining visible travel reaches the far edge.
    const speed = finishSweepPlaybackRate(geometry.values)
    const remainingMs = remainingSweepMs(animation.currentTime,
      geometry.values.durationMs, geometry.values.visibleFraction, speed)
    const endSweep = () => setSweepVisible(false)
    const onIteration = (event: AnimationEvent) => {
      if (event.animationName === animation.animationName) endSweep()
    }
    root?.addEventListener("animationiteration", onIteration)
    animation.updatePlaybackRate(speed)
    const fallback = setTimeout(endSweep, remainingMs + 40)
    return () => {
      clearTimeout(fallback)
      root?.removeEventListener("animationiteration", onIteration)
    }
  }, [running, sweepVisible])
  const hasClock = item.name === "summary" || item.name === "shell" || item.name === "Shell"
    || item.name === "TerminalRun" || item.name === "TerminalWrite"
    || (item.name === "Terminal" && (item.payload.action === "run" || item.payload.action === "write"))
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running || !hasClock) return undefined
    setNow(Date.now())
    const ticker = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(ticker)
  }, [running, hasClock])

  const start = item.lifecycle?.startedAtMs ?? (summaryRunning && item.name === "summary"
    && "startedAtMs" in item.payload ? item.payload.startedAtMs : undefined)
  const elapsed = start !== undefined && hasClock
    ? Math.max(0, Math.floor(((running ? now : item.lifecycle?.finishedAtMs ?? now) - start) / 1000))
    : undefined
  let content
  if (item.name === "summary" && elapsed !== undefined) {
    const status = running ? "running" : "completed"
    content = renderTool("summary", { status, seconds: elapsed })
  } else if ((item.name === "shell" || item.name === "Shell") && elapsed !== undefined) {
    content = renderTool(item.name, { ...item.payload, seconds: elapsed,
      status: item.lifecycle?.status ?? "completed" })
  } else if ((item.name === "TerminalRun" || item.name === "TerminalWrite" || item.name === "Terminal") && elapsed !== undefined) {
    content = renderTool(item.name, { ...item.payload, seconds: elapsed,
      ...(running ? { status: "running" } : {}) }, terminalRequestBuffer)
  } else if (item.name === "web" || item.name === "webfetch") {
    content = renderTool(item.name, item.payload, undefined, running ? "running" : "completed")
  } else {
    content = renderTool(item.name, item.payload, terminalRequestBuffer)
  }
  return <div className="tool-sweep" data-tool-sweep={sweepVisible ? "active" : undefined} ref={sweepRoot}>
    {content}
  </div>
}
