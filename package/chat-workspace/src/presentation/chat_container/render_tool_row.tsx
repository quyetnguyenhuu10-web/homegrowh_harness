import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ChatRenderItem, TerminalRequestBuffer } from "./types.js"
import { renderTool } from "../tool_renderer.public.js"
import { WorkspaceAccessInline } from "./workspace_access_inline.js"
import {
  runningSweepPlaybackRate, finishSweepPlaybackRate, remainingSweepMs, type SweepGeometry,
} from "./sweep_velocity.js"

type ToolItem = Extract<ChatRenderItem, { type: "tool" }>

const animatedHeading = [
  ".tool-heading__primary", ".read-tool__heading", ".edit-tool__heading",
  ".write-tool__heading", ".shell-tool__heading", ".cancel-tool__text",
].join(", ")

function sweepGeometry(root: HTMLElement, animation: CSSAnimation): {
  target: HTMLElement; values: SweepGeometry
} | null {
  const kind = animation.animationName
  const selector = kind === "compaction-title-scan" ? ".compaction-tool__title"
    : animatedHeading
  const target = root.querySelector<HTMLElement>(selector)
  const duration = animation.effect?.getComputedTiming().duration
  if (!target || typeof duration !== "number" || duration <= 0) return null
  const width = target.getBoundingClientRect().width
  if (!Number.isFinite(width) || width <= 0) return null
  const bandProperty = kind === "compaction-title-scan"
    ? "--compaction-scan-width" : "--tool-sweep-band"
  const declared = Number.parseFloat(getComputedStyle(target).getPropertyValue(bandProperty))
  const band = Number.isFinite(declared) && declared > 0 ? declared
    : kind === "compaction-title-scan" ? 168 : 140
  return {
    target,
    values: {
      width, band, durationMs: duration,
      visibleFraction: 1,
    },
  }
}

/** The clock is owned by the mounted row, never by the buffer or a global timer. */
export function RenderToolRow({ item, terminalRequestBuffer, copyText }: {
  item: ToolItem; terminalRequestBuffer?: TerminalRequestBuffer; copyText?: (text: string) => Promise<void>
}) {
  const summaryRunning = item.name === "summary"
    && (item.payload.status === "running" || item.payload.status === "runing")
  const running = item.lifecycle?.status === "running" || (item.lifecycle === undefined && summaryRunning)
  const [sweepVisible, setSweepVisible] = useState(running)
  const sweepRoot = useRef<HTMLDivElement>(null)
  const wasRunning = useRef(running)
  useLayoutEffect(() => {
    const root = sweepRoot.current
    const animation = root?.getAnimations?.({ subtree: true }).find((entry): entry is CSSAnimation =>
      typeof CSSAnimation !== "undefined" && entry instanceof CSSAnimation && [
        "tool-heading-sweep", "compaction-title-scan",
      ].includes(entry.animationName))
    const geometry = root && animation ? sweepGeometry(root, animation) : null
    if (running) {
      wasRunning.current = true
      if (!sweepVisible) setSweepVisible(true)
      // A width-aware full pass always takes RUNNING_SWEEP_MS, even though
      // Compaction and regular headings may have different CSS durations.
      // Changing playbackRate keeps the same animation and current phase.
      if (animation && geometry) animation.updatePlaybackRate(runningSweepPlaybackRate(geometry.values))
      return undefined
    }
    if (!wasRunning.current) return undefined
    wasRunning.current = false
    if (!animation || typeof animation.currentTime !== "number") {
      setSweepVisible(false)
      return undefined
    }
    if (!geometry) {
      setSweepVisible(false)
      return undefined
    }
    // Continue the current sweep at a relative speed that covers the *whole*
    // measured heading in FINISH_SWEEP_MS. Only the unfinished fraction runs.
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
  if (item.name === "RequestWorkspaceAccess") {
    const status = item.lifecycle?.status === "failed" || item.payload.status === "failed" ? "failed"
      : item.lifecycle?.status === "running" || item.payload.status === "running"
        && item.lifecycle?.status !== "completed" ? "running" : "completed"
    content = <WorkspaceAccessInline payload={item.payload} status={status}/>
  } else if (item.name === "ExtensionDeploy" || item.name === "ExtensionOpen" || item.name === "ExtensionList") {
    content = renderTool(item.name, item.payload, undefined, running ? "running" : "completed", copyText)
  } else if (item.name === "summary" && elapsed !== undefined) {
    const status = running ? "running" : "completed"
    content = renderTool("summary", { status, seconds: elapsed }, undefined, undefined, copyText)
  } else if ((item.name === "shell" || item.name === "Shell") && elapsed !== undefined) {
    content = renderTool(item.name, { ...item.payload, seconds: elapsed,
      status: item.lifecycle?.status === "running" ? "running" : "completed" }, undefined, undefined, copyText)
  } else if ((item.name === "TerminalRun" || item.name === "TerminalWrite" || item.name === "Terminal") && elapsed !== undefined) {
    content = renderTool(item.name, { ...item.payload, seconds: elapsed,
      ...(running ? { status: "running" } : {}) }, terminalRequestBuffer, undefined, copyText)
  } else if (item.name === "web" || item.name === "webfetch" || item.name === "view_image" || item.name === "mcp") {
    content = renderTool(item.name, item.payload, undefined, running ? "running" : "completed", copyText)
  } else {
    content = renderTool(item.name, item.payload, terminalRequestBuffer, undefined, copyText)
  }
  return <div className="tool-sweep" data-tool-sweep={sweepVisible ? "active" : undefined} ref={sweepRoot}>
    {content}
  </div>
}
