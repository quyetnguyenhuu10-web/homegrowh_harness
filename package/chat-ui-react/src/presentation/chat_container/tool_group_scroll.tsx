import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Icon } from "../icons.shared_leaf.js"
import { getLocale, translate, useLocale, type TranslationKey } from "../../i18n/locale.shared_leaf.js"
import { createToolGroupFollower } from "./tool_group_follow.shared_leaf.js"
import { RUNNING_SWEEP_MS } from "./sweep_velocity.shared_leaf.js"
import { measureSweepTextLines, sweepLineKeyframes } from "./sweep_line_path.shared_leaf.js"
import type { ChatRenderItem } from "./types.contract.js";

/** Errors are execution timeline peers, never tool invocations or statistics. */
function executionRow(row: ChatRenderItem | undefined): boolean {
  return row?.type === "error" || row?.type === "tool"
}
/** The grouping rule and its retained boundaries must admit exactly the
 * same kinds of execution row, including a run beginning with an error. */
export function retainedToolRunBoundaries(groups: readonly (readonly ChatRenderItem[])[],
  rowId: (row: ChatRenderItem) => string) {
  const starts = new Set<string>(), ends = new Set<string>()
  for (const group of groups) {
    if (!executionRow(group[0])) continue
    starts.add(rowId(group[0]!))
    ends.add(rowId(group[group.length - 1]!))
  }
  return { starts, ends }
}
export function groupToolRuns(rows: readonly ChatRenderItem[],
  retainedGroupStarts?: ReadonlySet<string>,
  retainedGroupEnds?: ReadonlySet<string>,
  rowId?: (row: ChatRenderItem) => string): readonly (readonly ChatRenderItem[])[] {
  const groups: ChatRenderItem[][] = []
  for (const row of rows) {
    const last = groups.at(-1)
    // Cancel, retry and summary are peer status branches inside the execution run,
    // never children of a collapsible ToolGroupScroll.
    // A newly prepended/extended page must not merge across the boundaries
    // of an existing mounted tool group. The old DOM group's identity and
    // contents are the two-edge page transaction's geometric reference.
    if (executionRow(row) && last && executionRow(last[0])
      && !(retainedGroupStarts?.has(rowId?.(row) ?? row.id ?? ""))
      && !(retainedGroupEnds?.has(rowId?.(last.at(-1)!) ?? last.at(-1)?.id ?? ""))) last.push(row)
    else groups.push([row])
  }
  return groups
}

/** A statistics sweep ends only when later transcript content contains text. */
export function statisticsSweepStates(groups: readonly (readonly ChatRenderItem[])[]): boolean[] {
  const active = new Array<boolean>(groups.length)
  let encounteredText = false
  for (let index = groups.length - 1; index >= 0; index--) {
    const first = groups[index]![0]
    active[index] = !encounteredText && first?.type === "tool" && first.name !== "cancel"
    if (groups[index]!.some(item => (item.type === "reply" || item.type === "thinking"
      || item.type === "user") && item.content.trim().length > 0)) encounteredText = true
  }
  return active
}

/** One native tool call can render several independent file/terminal bubbles.
 * Expand only at the presentation boundary: the durable tool still has one
 * call ID. Native terminal events target terminalId alone.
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
      const nativeIds = item.payload.nativeCommands ?? []
      const count = Math.max(commands.length, native.length)
      for (let index = 0; index < count; index++) {
        const record = native[index] && typeof native[index] === "object" && !Array.isArray(native[index])
          ? native[index] as Record<string, unknown> : null
        // Native allocations may arrive out of order. Bind by command index,
        // never by array arrival order when an explicit index is present.
        // A pending batch contains null slots for commands not yet allocated.
        const allocation = nativeIds.some(nativeId => nativeId?.index !== undefined)
          ? nativeIds.find(nativeId => nativeId?.index === index) : nativeIds[index]
        const terminalId = [allocation?.terminalId, record?.terminalId, record?.terminal_id,
          item.payload.result?.terminalId]
          .find(value => typeof value === "string")
        const command = typeof record?.command === "string" ? record.command
          : typeof commands[index] === "string" ? commands[index] : ""
        // Stream index is not a process identity: match the unique terminalId.
        const stream = item.payload.streams?.find(value => value.terminalId === terminalId)
        const failedStart = record?.status === "failed"
        // A pending snapshot has success=false before native returns a result.
        // Once a pipe allocation is live this MUST remain an active UI row.
        const parentRunning = item.lifecycle?.status === "running"
        const finished = failedStart || stream?.completed === true
          || item.payload.success === false && item.payload.result?.batch !== true && !parentRunning
        // The parent lifecycle measures the entire multi-command invocation.
        // Never reuse its completion timestamp for an individual child.
        const nativeStart = record?.startedAtMs ?? allocation?.startedAtMs
        const commandStart = typeof nativeStart === "number"
          && Number.isSafeInteger(nativeStart) && nativeStart >= 0
          ? nativeStart : undefined
        const commandFinish = typeof record?.finishedAtMs === "number"
          && Number.isSafeInteger(record.finishedAtMs) && record.finishedAtMs >= (commandStart ?? 0)
          ? record.finishedAtMs : undefined
        // Old native results have no per-process timestamps. A *single*
        // completed command can use its sole parent tool clock as an
        // explicitly approximate fallback. In a real multi-command batch it
        // is impossible to assign the parent clock to any individual command.
        const legacySingleClock = count === 1 && finished
          && commandStart === undefined && commandFinish === undefined
          && item.lifecycle?.status === "completed"
          && item.lifecycle.finishedAtMs !== undefined
          && item.lifecycle.finishedAtMs >= item.lifecycle.startedAtMs
        const lifecycle = item.lifecycle ? {
          ...item.lifecycle,
          startedAtMs: commandStart ?? item.lifecycle.startedAtMs,
          // UI rows stay neutral even when a native command failed. The full
          // error belongs inside the command bubble, not on the row/header.
          status: finished ? "completed" as const : "running" as const,
          finishedAtMs: finished ? commandFinish
            ?? (legacySingleClock ? item.lifecycle.finishedAtMs : undefined) : undefined,
        } : undefined
        const result = record ? { ...record, terminalId,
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
            nativeCommands: undefined,
            status: finished ? "completed" : "running",
            // This child is display-only. Never inherit parent seconds, even
            // when the parent result is a legacy batch without native times.
            seconds: undefined,
            // Pending native starts carry the terminal_started event time.
            // The final native result, when available, has the exact clock.
            approximateDuration: legacySingleClock
              || record?.startedAtMs === undefined && allocation?.startedAtMs !== undefined,
            commandStartedAtMs: commandStart,
            commandView: true,
            // A still-running resident process is NOT enough: once the
            // TerminalRun result has returned to the model it is immutable.
            earlyFinishPendingResult: item.payload.earlyFinishPendingResult === true
              || item.payload.earlyFinishPendingResult === undefined && item.payload.result === null,
          },
          ...(lifecycle ? { lifecycle } : {}),
        })
      }
      continue
    }
    if (item.type === "tool" && item.name === "TerminalManager") {
      // One Manager invocation may inspect many terminal IDs. Split only the
      // presentation: native call/result correlation and DB history stay intact.
      const { arguments: args, result } = item.payload
      const grouped = Array.isArray(result?.terminals) ? result.terminals : []
      const states = Array.isArray(item.payload.terminalStates) ? item.payload.terminalStates : grouped
      const commands = Array.isArray(result?.commands) ? result.commands : []
      const ids: string[] = []
      const addId = (value: unknown) => {
        if (typeof value === "string" && value.length > 0 && !ids.includes(value)) ids.push(value)
      }
      if (Array.isArray(args.terminalIds) && args.terminalIds.length > 0) {
        for (const id of args.terminalIds) addId(id)
      } else if (Array.isArray(result?.terminalIds) && result.terminalIds.length > 0) {
        for (const id of result.terminalIds) addId(id)
      } else {
        for (const state of states) {
          if (state && typeof state === "object" && "terminalId" in state) addId(state.terminalId)
        }
        for (const entry of commands) {
          if (entry && typeof entry === "object" && "terminalId" in entry) addId(entry.terminalId)
        }
      }
      if (ids.length > 1 && (item.payload.success !== false || result !== null)) {
        for (const terminalId of ids) {
          const state = states.find(value => value && typeof value === "object"
            && "terminalId" in value && value.terminalId === terminalId)
          const matched = commands.filter(value => value && typeof value === "object"
            && "terminalId" in value && value.terminalId === terminalId)
          const ownCommands = matched.length > 0 ? matched
            : state && typeof state === "object" && "commands" in state && Array.isArray(state.commands)
              ? state.commands : []
          const native = state && typeof state === "object" ? state as Record<string, unknown> : null
          const own = ownCommands[0] && typeof ownCommands[0] === "object"
            ? ownCommands[0] as Record<string, unknown> : null
          expanded.push({
            ...item,
            ...(item.id === undefined ? {} : { id: `${item.id}:terminal:${terminalId}` }),
            payload: {
              ...item.payload,
              arguments: { terminalId },
              // Never expose the other terminals' status/log in this row.
              result: result === null ? null : {
                terminalId, commands: ownCommands,
                ...(native ? { terminals: [native] } : {}),
                status: native?.status ?? own?.status ?? result.status,
                running: native?.running ?? own?.running ?? result.running,
                exitCode: native?.exitCode ?? own?.exitCode ?? result.exitCode,
                logPath: native?.logPath ?? own?.logPath ?? result.logPath,
              },
              terminalStates: item.payload.terminalStates?.filter(terminalState => terminalState.terminalId === terminalId),
            },
          })
        }
        continue
      }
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
            // Each expanded read bubble needs its own native type marker for
            // directory/file UI labeling; never merge results across paths.
            ...(result?.filePath === entry.filePath && typeof result.output === "string"
              ? { output: result.output } : {}),
          },
          ...(result === undefined || item.lifecycle === undefined || item.lifecycle.status === "running" ? {} : {
            // Every native read result finishes its UI lifecycle regardless of outcome.
            lifecycle: { ...item.lifecycle, status: "completed" },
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
  // Native tool names and counted operations never depend on UI language.
  const keys = TOOL_STATISTIC_KEYS[name]
  if (keys) return translate(count === 1 ? keys[0] : keys[1])
  const computerAction = /^Computer(Move|LeftClick|RightClick|DoubleClick|Scroll|TypeText|PressKey|Drag)(Point|Element)$/.exec(name)
  if (computerAction) {
    const actionKey = COMPUTER_ACTION_KEYS[computerAction[1] as keyof typeof COMPUTER_ACTION_KEYS]
    return translate(count === 1 ? "toolGroup.computerAction" : "toolGroup.computerActions", {
      action: translate(actionKey),
      target: translate(computerAction[2] === "Point" ? "toolGroup.point" : "toolGroup.element"),
    })
  }
  // Unknown plugin tools retain their original names in Vietnamese.
  if (getLocale() === "vi") return name
  if (count === 1) return name
  if (name === "run command") return "run commands"
  if (name === "todo") return "todos"
  if (name.endsWith("s")) return `${name}es`
  return `${name}s`
}

const TOOL_STATISTIC_KEYS: Record<string, readonly [TranslationKey, TranslationKey]> = {
  retry: ["tool.retry.title", "tool.retry.title"],
  read: ["toolGroup.read", "toolGroup.reads"],
  write: ["toolGroup.write", "toolGroup.writes"],
  edit: ["toolGroup.edit", "toolGroup.edits"],
  "run command": ["toolGroup.runCommand", "toolGroup.runCommands"],
  todo: ["toolGroup.todo", "toolGroup.todos"],
  "xin quyền": ["toolGroup.accessRequest", "toolGroup.accessRequests"],
  RequestWorkspaceAccess: ["toolGroup.accessRequest", "toolGroup.accessRequests"],
  SessionPermissions: ["toolGroup.sessionPermissions", "toolGroup.sessionPermissionsPlural"],
  TerminalRun: ["toolGroup.terminalRun", "toolGroup.terminalRuns"],
  TerminalInput: ["toolGroup.terminalInput", "toolGroup.terminalInputs"],
  TerminalKill: ["toolGroup.terminalKill", "toolGroup.terminalKills"],
  TerminalManager: ["toolGroup.terminalManager", "toolGroup.terminalManagers"],
  TerminalWrite: ["toolGroup.terminalWrite", "toolGroup.terminalWrites"],
  Terminal: ["toolGroup.terminal", "toolGroup.terminals"],
  mcp: ["toolGroup.mcp", "toolGroup.mcps"],
  web: ["toolGroup.web", "toolGroup.webs"],
  webfetch: ["toolGroup.webFetch", "toolGroup.webFetches"],
  summary: ["toolGroup.summary", "toolGroup.summaries"],
  cancel: ["toolGroup.cancel", "toolGroup.cancels"],
  view_image: ["toolGroup.viewImage", "toolGroup.viewImages"],
  glob: ["toolGroup.glob", "toolGroup.globs"],
  grep: ["toolGroup.grep", "toolGroup.greps"],
  SendMessage: ["toolGroup.sendMessage", "toolGroup.sendMessages"],
  ListConversations: ["toolGroup.listConversations", "toolGroup.listConversations"],
  ExtensionDeploy: ["toolGroup.extensionDeploy", "toolGroup.extensionDeploys"],
  ExtensionOpen: ["toolGroup.extensionOpen", "toolGroup.extensionOpens"],
  ExtensionList: ["toolGroup.extensionList", "toolGroup.extensionLists"],
  ComputerRegisterSession: ["toolGroup.computerRegister", "toolGroup.computerRegisters"],
  ComputerCancelSession: ["toolGroup.computerCancel", "toolGroup.computerCancels"],
  ComputerScanWindows: ["toolGroup.computerScan", "toolGroup.computerScans"],
  ComputerScreenshotWindow: ["toolGroup.computerScreenshot", "toolGroup.computerScreenshots"],
  ComputerGetWindow: ["toolGroup.computerWindow", "toolGroup.computerWindows"],
  ComputerListElements: ["toolGroup.computerElements", "toolGroup.computerElements"],
}
const COMPUTER_ACTION_KEYS = {
  Move: "tool.computer.move",
  LeftClick: "tool.computer.leftClick",
  RightClick: "tool.computer.rightClick",
  DoubleClick: "tool.computer.doubleClick",
  Scroll: "tool.computer.scroll",
  TypeText: "tool.computer.type",
  PressKey: "tool.computer.press",
  Drag: "tool.computer.drag",
} as const satisfies Record<string, TranslationKey>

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
export function ToolGroupScroll({ rowId, items, children, sweepActive = true, showStatistics = true }: {
  rowId: string; items: readonly ChatRenderItem[]; children: ReactNode;
  sweepActive?: boolean; showStatistics?: boolean
}) {
  useLocale() // Switch labels without remounting the group.
  const statistics = summarizeToolRun(items)
  const [expanded, setExpanded] = useState(true)
  const regionId = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const follower = useRef<ReturnType<typeof createToolGroupFollower> | null>(null)
  // display:none may reset a nested scroller's scrollTop in Chromium. Keep
  // the reader's offset while the group is collapsed and restore it before
  // the first expanded paint, not in a later ResizeObserver notification.
  const collapsedScrollTop = useRef<number | null>(null)
  const statisticsText = useRef<HTMLSpanElement>(null)
  const refreshStatisticsSweep = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const target = statisticsText.current
    if (!target || !sweepActive || typeof target.animate !== "function"
      || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return undefined
    let current: Animation | null = null
    let signature = ""
    const clear = () => {
      current?.cancel()
      current = null
      signature = ""
      delete target.dataset.toolSweepLines
      target.style.removeProperty("--tool-sweep-line-height")
    }
    const update = () => {
      const lines = measureSweepTextLines(target)
      if (lines.length < 2) { if (current) clear(); return }
      const band = Number.parseFloat(getComputedStyle(target).getPropertyValue("--statistics-sweep-band")) || 140
      const height = Math.max(...lines.map(line => line.height))
      const nextSignature = JSON.stringify({ lines, band, height })
      if (nextSignature === signature) return
      const previousTime = typeof current?.currentTime === "number" ? current.currentTime : 0
      const phase = previousTime / RUNNING_SWEEP_MS % 1
      target.dataset.toolSweepLines = "true"
      target.style.setProperty("--tool-sweep-line-height", `${height}px`)
      const next = target.animate(sweepLineKeyframes(lines, band), {
        duration: RUNNING_SWEEP_MS, iterations: Infinity, easing: "linear",
      })
      next.currentTime = phase * RUNNING_SWEEP_MS
      current?.cancel()
      current = next
      signature = nextSignature
    }
    refreshStatisticsSweep.current = update
    update()
    const observer = new ResizeObserver(update)
    observer.observe(target)
    return () => {
      observer.disconnect()
      refreshStatisticsSweep.current = () => {}
      clear()
    }
  }, [sweepActive])
  useLayoutEffect(() => refreshStatisticsSweep.current())
  useLayoutEffect(() => {
    const node = viewport.current, inner = content.current
    if (!node || !inner) return
    const controller = createToolGroupFollower(node)
    follower.current = controller
    const update = () => controller.resized()
    // The transcript addresses this viewport's follower when restoring a page.
    const restore = (event: Event) => {
      const top = (event as CustomEvent<{ scrollTop: number }>).detail?.scrollTop
      if (typeof top === "number" && Number.isFinite(top)) controller.restore(top)
    }
    node.addEventListener("hh-tool-group-restore", restore)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    observer.observe(inner)
    return () => { node.removeEventListener("hh-tool-group-restore", restore); observer.disconnect(); follower.current = null }
  }, [])
  // A new tool row may commit before its ResizeObserver notification. The
  // expanded viewport must also settle synchronously before Chromium paints.
  useLayoutEffect(() => {
    if (!expanded) return
    const node = viewport.current
    if (node && collapsedScrollTop.current !== null) {
      node.scrollTop = collapsedScrollTop.current
      collapsedScrollTop.current = null
    }
    follower.current?.resized()
  })
  return <div className="transcript-row transcript-row--tool transcript-row--ai-bubble-group tool-group" data-row-id={rowId}>
    {showStatistics && <button type="button" className="tool-group__statistics" data-running={sweepActive}
      aria-expanded={expanded}
      title={statistics.tools.map(tool => `${tool.count} ${toolStatisticLabel(tool.name, tool.count)}`).join(", ")}
      aria-controls={regionId} onClick={() => {
        if (expanded && viewport.current)
          collapsedScrollTop.current = viewport.current.scrollTop
        setExpanded(current => !current)
      }}>
      <span className="tool-group__tool-counts" ref={statisticsText}>
        {statistics.tools.map((tool, index) => <span key={tool.name} className="tool-group__stat">
          {index > 0 && <span className="tool-group__separator">, </span>}
          <ToolGroupCount count={tool.count} />{" "}
          <span className="tool-group__stat-name">{toolStatisticLabel(tool.name, tool.count)}</span>
        </span>)}
      </span>
      <Icon name="chevron" size={14} className="tool-group__chevron"/>
    </button>}
    <div className="tool-group__viewport-shell">
    <div id={regionId} hidden={!expanded} className="tool-group__scroll" ref={viewport} tabIndex={0}
      role="region" aria-label={translate("toolGroup.region")} onScroll={event => {
        event.stopPropagation()
        if (event.target !== event.currentTarget) return
        follower.current?.scrolled()
      }} onWheel={event => {
        const node = event.currentTarget
        if (node.scrollHeight <= node.clientHeight + 1) return
        event.stopPropagation()
        // Wheel input inside a terminal/code block belongs to that nested
        // viewport, not to this tool group's follow policy.
        const target = event.target
        const nested = target instanceof Element ? target.closest<HTMLElement>(
          ".terminal-tool__viewport, .xterm, .terminal-manager__output, " +
          ".markdown pre, [data-streamdown='code-block-body'], " +
          "[data-streamdown='table-wrapper'] > div") : null
        if (nested && nested !== node && (nested.matches(".terminal-tool__viewport, .xterm")
          || nested.scrollHeight > nested.clientHeight + 1)) return
        follower.current?.wheel(event.deltaY)
      }} onKeyDown={event => {
        if (event.target === event.currentTarget) follower.current?.key(event.key)
      }} onPointerDown={event => {
        if (event.target === event.currentTarget) follower.current?.pointerDown()
      }} onPointerUp={() => follower.current?.pointerUp()}
        onPointerCancel={() => follower.current?.pointerUp()}>
      <div className="tool-group__content" ref={content}>{children}</div>
    </div>
    </div>
  </div>
}
