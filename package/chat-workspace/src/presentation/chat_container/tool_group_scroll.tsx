import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { runningSweepPlaybackRate, finishSweepPlaybackRate, remainingSweepMs } from "./sweep_velocity.js"
import { Icon } from "../icons.js"
import type { ChatRenderItem } from "./types.js"

/** Presentation-only runs. Any non-tool row ends the current scroll region. */
export function groupToolRuns(rows: readonly ChatRenderItem[]): readonly (readonly ChatRenderItem[])[] {
  const groups: ChatRenderItem[][] = []
  for (const row of rows) {
    const last = groups.at(-1)
    // Cancel is a lifecycle separator, not one more item in the scrollable
    // tool transcript. It must remain visible even when a tool group is
    // collapsed or its output is long enough to scroll internally.
    if (row.type === "tool" && row.name !== "cancel"
      && last?.[0]?.type === "tool" && last[0].name !== "cancel") last.push(row)
    else groups.push([row])
  }
  return groups
}

/** One native tool call can render several independent file/terminal bubbles.
 * Expand only at the presentation boundary: the durable tool still has one
 * call ID. Native terminal events continue to target terminalId+commandId.
 * Cache by immutable source row so unrelated streams do not remount bubbles. */
const readBubbleCache = new WeakMap<Extract<ChatRenderItem, { type: "tool" }>, readonly ChatRenderItem[]>()

export function expandReadToolRows(items: readonly ChatRenderItem[]): readonly ChatRenderItem[] {
  const expanded: ChatRenderItem[] = []
  for (const item of items) {
    if (item.type === "tool" && item.name === "TerminalRun"
      && item.payload.action === "run" && Array.isArray(item.payload.arguments.commands)
      && item.payload.arguments.commands.length > 0) {
      // Keep one presentation row per command, just as separate TerminalRun
      // calls did previously. Even if the entire call was rejected before
      // process creation, keep every requested command visible with the
      // original error JSON from the parent payload. These children are
      // display-only, never native processes or new durable tool calls.
      const commands = item.payload.arguments.commands
      const native = Array.isArray(item.payload.result?.commands) ? item.payload.result.commands : []
      const count = Math.max(commands.length, native.length)
      for (let index = 0; index < count; index++) {
        const record = native[index] && typeof native[index] === "object" && !Array.isArray(native[index])
          ? native[index] as Record<string, unknown> : null
        const rawId = record?.commandId ?? record?.command_id
        const commandId = typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
          ? rawId : null
        const terminalId = [record?.terminalId, record?.terminal_id,
          item.payload.result?.terminalId, item.payload.arguments.terminalId]
          .find(value => typeof value === "string")
        const command = typeof record?.command === "string" ? record.command
          : typeof commands[index] === "string" ? commands[index] : ""
        // Stream index is not a process identity: only match the native pair.
        const stream = commandId === null ? undefined : item.payload.streams?.find(value =>
          value.terminalId === terminalId && value.commandId === commandId)
        const failedStart = commandId === null && record?.status === "failed"
        const finished = failedStart || stream?.completed === true
          || item.payload.success === false && item.payload.result?.batch !== true
        const lifecycle = item.lifecycle ? {
          ...item.lifecycle,
          // UI rows stay neutral even when a native command failed. The full
          // error belongs inside the command bubble, not on the row/header.
          status: finished ? "completed" as const : "running" as const,
          ...(!finished ? { finishedAtMs: undefined } : {}),
        } : undefined
        const result = record ? { ...record, terminalId, commandId,
          ...(record.command === undefined ? { command } : {}) } : null
        expanded.push({
          ...item,
          ...(item.id === undefined ? {} : { id: `${item.id}:command:${index}` }),
          // A display-only child is NOT a new executable tool call.
          payload: {
            ...item.payload,
            arguments: { command, terminalId, pty: item.payload.result?.pty ?? item.payload.arguments.pty },
            result,
            stream: stream && { ansiBase64: stream.ansiBase64, completed: stream.completed },
            streams: undefined,
            status: finished ? "completed" : "running",
            commandView: true,
          },
          ...(lifecycle ? { lifecycle } : {}),
        })
      }
      continue
    }
    if (item.type !== "tool" || item.name !== "read"
      || !Array.isArray(item.payload.reads) || item.payload.reads.length === 0) {
      expanded.push(item)
      continue
    }
    let bubbles = readBubbleCache.get(item)
    if (!bubbles) {
      bubbles = item.payload.reads.map((entry, index): ChatRenderItem => {
        const result = item.payload.results?.[index]
        return {
          ...item,
          ...(item.id === undefined ? {} : { id: `${item.id}:read:${index}` }),
          payload: {
            filePath: entry.filePath,
            offset: entry.offset,
            limit: entry.limit,
            ...(result === undefined ? {} : { success: result.ok }),
          },
          ...(result === undefined || item.lifecycle === undefined || item.lifecycle.status === "running" ? {} : {
            lifecycle: { ...item.lifecycle, status: result.ok ? "completed" : "failed" },
          }),
        }
      })
      readBubbleCache.set(item, bubbles)
    }
    expanded.push(...bubbles)
  }
  return expanded
}

/** Count visible operations, not native invocations or lifecycle updates.
 * Read and TerminalRun expand one display row per item. */
export function summarizeToolRun(items: readonly ChatRenderItem[]) {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (item.type !== "tool") continue
    const name = item.name === "RequestWorkspaceAccess" ? "xin quyền"
      : item.name === "Shell" || item.name === "shell" ? "run command"
      : item.name === "edit_file" ? "edit"
      : item.name === "todo_write" || item.name === "todowrite" ? "todo" : item.name
    const operations = (item.name === "edit_file" || item.name === "edit")
      && "edits" in item.payload && Array.isArray(item.payload.edits)
      && item.payload.edits.length > 0 ? item.payload.edits.length
      : item.name === "write" && "writes" in item.payload && Array.isArray(item.payload.writes)
        && item.payload.writes.length > 0 ? item.payload.writes.length : 1
    counts.set(name, (counts.get(name) ?? 0) + operations)
  }
  return {
    total: [...counts.values()].reduce((sum, count) => sum + count, 0),
    tools: [...counts].map(([name, count]) => ({ name, count })),
  }
}

export function toolStatisticLabel(name: string, count: number): string {
  if (count === 1) return name
  if (name === "run command") return "run commands"
  if (name === "todo") return "todos"
  if (name.endsWith("s")) return `${name}es`
  return `${name}s`
}

type ToolCountTransition = { from: number; to: number }

/** Align by place value: a digit that has not changed never leaves the screen. */
export function countDigitSlots(from: number, to: number): { old: string; next: string }[] {
  const size = Math.max(String(from).length, String(to).length)
  const old = String(from).padStart(size, " ")
  const next = String(to).padStart(size, " ")
  return Array.from({ length: size }, (_, index) => ({ old: old[index]!, next: next[index]! }))
}

/** Render the transition on the FIRST changed-count render, before layout
 * effects run: the replacement value must never flash in fully rendered form. */
function ToolGroupCount({ count }: { count: number }) {
  const previous = useRef(count)
  const [transition, setTransition] = useState<ToolCountTransition | null>(null)
  const active = previous.current !== count
    ? { from: previous.current, to: count }
    : transition?.to === count ? transition : null
  useLayoutEffect(() => {
    const from = previous.current
    if (from === count) return undefined
    previous.current = count
    setTransition({ from, to: count })
    const timer = setTimeout(() => setTransition(current => current?.to === count ? null : current), 360)
    return () => clearTimeout(timer)
  }, [count])
  if (!active) return <span className="tool-group__count">{count}</span>
  return <span className="tool-group__count" data-changing="true">
    <span className="tool-group__count-readable">{count}</span>
    {countDigitSlots(active.from, active.to).map(({ old, next }, index) =>
      <span className="tool-group__digit" aria-hidden="true" key={index}>
        {old === next
          ? <span className="tool-group__digit-steady">{next}</span>
          : <>
            {old !== " " && <span className="tool-group__digit-old" key={`out:${active.from}:${active.to}:${index}`}>{old}</span>}
            {next !== " " && <span className="tool-group__digit-new" key={`in:${active.from}:${active.to}:${index}`}>{next}</span>}
          </>}
      </span>)}
  </span>
}

/** One mounted run owns its scroll position, derived statistics and edge fades. */
export function ToolGroupScroll({ rowId, items, children, running = false }: {
  rowId: string; items: readonly ChatRenderItem[]; children: ReactNode; running?: boolean
}) {
  const statistics = summarizeToolRun(items)
  const [expanded, setExpanded] = useState(true)
  const [finishing, setFinishing] = useState(false)
  const wasRunning = useRef(running)
  const statisticsKey = statistics.tools.map(tool => `${tool.name}:${tool.count}`).join("\0")
  const finishPhase = finishing || !running && wasRunning.current
  const regionId = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const sweepRoot = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  useEffect(() => {
    const previous = wasRunning.current
    wasRunning.current = running
    if (!previous || running) {
      if (running) setFinishing(false)
      return undefined
    }
    setFinishing(true)
    const timer = setTimeout(() => setFinishing(false), 650)
    return () => clearTimeout(timer)
  }, [running])
  useLayoutEffect(() => {
    const root = sweepRoot.current
    const target = root?.querySelector<HTMLElement>(".tool-group__tool-counts")
    const animation = root?.getAnimations?.({ subtree: true }).find(entry =>
      typeof CSSAnimation !== "undefined" && entry instanceof CSSAnimation
        && entry.animationName === "tool-heading-sweep") as CSSAnimation | undefined
    const duration = animation?.effect?.getComputedTiming().duration
    const width = target?.getBoundingClientRect().width ?? 0
    const band = target ? Number.parseFloat(getComputedStyle(target).getPropertyValue("--tool-sweep-band")) || 140 : 0
    if (!animation || !target || typeof duration !== "number" || width <= 0) return undefined
    const geometry = { width, band, durationMs: duration, visibleFraction: 1 }
    if (running) {
      animation.updatePlaybackRate(runningSweepPlaybackRate(geometry))
      return undefined
    }
    if (!finishPhase) return undefined
    animation.updatePlaybackRate(finishSweepPlaybackRate(geometry))
    const currentTime = typeof animation.currentTime === "number" ? animation.currentTime : 0
    const remaining = remainingSweepMs(currentTime, duration, 1, finishSweepPlaybackRate(geometry))
    return () => { if (remaining > 0) animation.updatePlaybackRate(finishSweepPlaybackRate(geometry)) }
  }, [running, finishPhase, statisticsKey])
  useLayoutEffect(() => {
    const node = viewport.current, inner = content.current
    if (!node || !inner) return
    const update = () => {
      if (node.hidden) return
      if (following.current) node.scrollTop = node.scrollHeight
      const maximum = Math.max(0, node.scrollHeight - node.clientHeight)
      node.dataset.shadowTop = String(node.scrollTop > 1)
      node.dataset.shadowBottom = String(maximum - node.scrollTop > 1)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])
  return <div ref={sweepRoot} className="transcript-row transcript-row--tool transcript-row--ai-bubble-group tool-group" data-row-id={rowId}>
    <button type="button" className="tool-group__statistics" data-running={running || finishPhase} data-finishing={finishPhase} aria-expanded={expanded}
      aria-controls={regionId} onClick={() => setExpanded(current => !current)}>
      <span className="tool-group__tool-counts">
        {statistics.tools.map((tool, index) => <span key={tool.name} className="tool-group__stat">
          {index > 0 && <span className="tool-group__separator">, </span>}
          <ToolGroupCount count={tool.count} />{" "}
          <span className="tool-group__stat-name">{toolStatisticLabel(tool.name, tool.count)}</span>
        </span>)}
      </span>
      <Icon name="chevron" size={14} className="tool-group__chevron"/>
    </button>
    <div id={regionId} hidden={!expanded} className="tool-group__scroll" ref={viewport} tabIndex={0}
      role="region" aria-label="Nhóm công cụ" onScroll={event => {
        event.stopPropagation()
        if (event.target !== event.currentTarget) return
        const node = event.currentTarget
        const remaining = node.scrollHeight - node.clientHeight - node.scrollTop
        following.current = remaining <= 1
        node.dataset.shadowTop = String(node.scrollTop > 1)
        node.dataset.shadowBottom = String(remaining > 1)
      }} onWheel={event => {
        const node = event.currentTarget
        if (node.scrollHeight <= node.clientHeight + 1) return
        event.stopPropagation()
        if (event.deltaY < 0) following.current = false
      }}>
      <div className="tool-group__content" ref={content}>{children}</div>
    </div>
  </div>
}
