import { useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Terminal as Xterm } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { useCopyFeedback } from "../../copy_feedback.shared_leaf.js"
import { inlineTypographyNames, readInlinePixelSize, readInlineTypography } from "../../inline_typography.shared_leaf.js"
import { ToolFrame } from "../presentation.shared_leaf.js"
import type { TerminalRequestBuffer } from "../../chat_container/types.contract.js";
import type { TerminalRenderPayload } from "./types.js"
// oxlint-disable-next-line import/no-unassigned-import -- xterm CSS
import "@xterm/xterm/css/xterm.css"
// oxlint-disable-next-line import/no-unassigned-import -- terminal viewport CSS
import "./styles.css"

const str = (v: unknown): string => typeof v === "string" ? v : ""
const int = (v: unknown): string => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : "?"
/** Use the unmodified structured error, not modelText or a synthetic wrapper. */
export const terminalErrorJson = (payload: TerminalRenderPayload): string | null => {
  const raw: unknown = payload.error ?? payload.result?.error
  return raw !== undefined && raw !== null ? JSON.stringify(raw, null, 2) : null
}
const MAX_EMBEDDED_TERMINAL_ROWS = 14
const MAX_EMBEDDED_TERMINAL_COLUMNS = 1024

/** Count visible VT buffer rows, not raw newlines. Xterm has already parsed
 * CR, ANSI cursor movement and physical wraps when this function is called.
 */
export function terminalContentRows(buffer: {
  baseY: number
  cursorY: number
  length: number
  getLine(index: number): { translateToString(trimRight?: boolean): string } | undefined
}): number {
  let lastVisible = buffer.baseY + buffer.cursorY + 1
  // Characters may remain below the cursor after a cursor-up escape sequence.
  for (let index = buffer.length - 1; index >= Math.max(0, buffer.length - MAX_EMBEDDED_TERMINAL_ROWS); index--) {
    if (buffer.getLine(index)?.translateToString(true)) {
      lastVisible = Math.max(lastVisible, index + 1)
      break
    }
  }
  return Math.max(1, Math.min(MAX_EMBEDDED_TERMINAL_ROWS, lastVisible))
}

/** Recover logical line widths from xterm's physical wrapped buffer lines.
 * Expanding the embedded terminal to this width makes long output scroll
 * horizontally instead of re-wrapping at the chat bubble's current width.
 */
export function terminalContentColumns(buffer: {
  length: number
  getLine(index: number): {
    isWrapped?: boolean
    getTrimmedLength?(): number
    translateToString(trimRight?: boolean): string
  } | undefined
}, columns: number): number {
  let longest = 1
  let current = 0
  for (let index = 0; index < buffer.length; index++) {
    const line = buffer.getLine(index)
    if (!line) { current = 0; continue }
    if (!line.isWrapped) current = 0
    const next = buffer.getLine(index + 1)
    const used = next?.isWrapped ? columns
      : (line.getTrimmedLength?.() ?? line.translateToString(true).length)
    current += Math.max(0, used)
    longest = Math.max(longest, current)
    if (longest >= MAX_EMBEDDED_TERMINAL_COLUMNS) return MAX_EMBEDDED_TERMINAL_COLUMNS
  }
  return longest
}

export function terminalViewportHeight(rows: number, cellHeight: number, insets: number): number {
  if (!Number.isFinite(rows) || !Number.isFinite(cellHeight) || !Number.isFinite(insets)
    || rows < 1 || cellHeight <= 0 || insets < 0) return 0
  return Math.ceil(Math.min(MAX_EMBEDDED_TERMINAL_ROWS, rows) * cellHeight + insets)
}

/** Convert the Host's cumulative base64 snapshots to their original PTY bytes. */
export function decodeTerminalStream(base64: string): Uint8Array {
  if (!base64) return new Uint8Array()
  try {
    const decoded = atob(base64)
    const bytes = new Uint8Array(decoded.length)
    for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index)
    return bytes
  } catch {
    return new Uint8Array()
  }
}

/** A pipe is not an interactive screen. CLI test runners may nevertheless
 * print terminal capability probes (including an unpaired alternate-screen
 * entry). Letting xterm execute those probes hides otherwise valid output.
 * Keep printable UTF-8, CR/LF/backspace/tab and ANSI SGR *color* sequences,
 * but never execute screen modes, cursor navigation or OSC/DCS control strings.
 * This is presentation-only: the Host's original bytes remain in DB/events,
 * and the Copy Output action continues to use the unmodified snapshot.
 */
export function pipeTerminalDisplayBytes(source: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(source.length)
  let written = 0
  let index = 0
  while (index < source.length) {
    const value = source[index]!
    if (value === 0x1b) {
      const introducer = source[index + 1]
      if (introducer === 0x5b) { // CSI: ESC [ ... final
        const start = index
        index += 2
        const params = index
        while (index < source.length && source[index]! >= 0x20 && source[index]! <= 0x3f) index++
        const intermediates = index
        while (index < source.length && source[index]! >= 0x20 && source[index]! <= 0x2f) index++
        const final = source[index]
        if (final !== undefined && final >= 0x40 && final <= 0x7e) {
          // Permit only numeric SGR parameters; CSI >4;1m is a keyboard
          // protocol instruction, not a color, despite the same final byte.
          let numeric = true
          for (let offset = params; offset < intermediates; offset++) {
            const ch = source[offset]!
            if (!((ch >= 0x30 && ch <= 0x39) || ch === 0x3b || ch === 0x3a)) {
              numeric = false
              break
            }
          }
          if (final === 0x6d && numeric && index === intermediates) {
            bytes.set(source.subarray(start, index + 1), written)
            written += index + 1 - start
          }
          index++
        } else if (index < source.length) index++
        continue
      }
      if (introducer === 0x5d || introducer === 0x50 || introducer === 0x5f
        || introducer === 0x5e || introducer === 0x58) { // OSC / DCS / APC / PM / SOS
        index += 2
        while (index < source.length) {
          if (source[index] === 0x07 || (source[index] === 0x1b && source[index + 1] === 0x5c)) {
            index += source[index] === 0x07 ? 1 : 2
            break
          }
          index++
        }
        continue
      }
      index += introducer === undefined ? 1 : 2
      continue
    }
    // Preserve terminal line behavior without forwarding other C0 controls.
    if (value >= 0x20 || value === 0x09 || value === 0x0a || value === 0x0d || value === 0x08) {
      bytes[written++] = value
    }
    index++
  }
  return bytes.subarray(0, written)
}

/** Append only new bytes; a trimmed or replaced snapshot requires replay. */
export function terminalStreamDelta(previous: Uint8Array, next: Uint8Array): {
  reset: boolean; bytes: Uint8Array
} {
  const reset = next.length < previous.length
    || previous.some((value, index) => next[index] !== value)
  return { reset, bytes: reset ? next : next.subarray(previous.length) }
}

const terminalTheme = {
  background: "#242424", foreground: "#b8b8b8", cursor: "#dedede", selectionBackground: "#585858",
  black: "#4a4a4a", red: "#d9858e", green: "#89bf9c", yellow: "#cbb887",
  blue: "#92acd4", magenta: "#bd9dcc", cyan: "#8ebcc7", white: "#d6d6d6",
  brightBlack: "#858585", brightRed: "#ef999f", brightGreen: "#98d4ad",
  brightYellow: "#dfd0a0", brightBlue: "#aac7ed", brightMagenta: "#d2b4df",
  brightCyan: "#a7d7db", brightWhite: "#f1f1f1",
}

/** Mounted browser VT terminal, driven exclusively by the caller's output snapshots. */
function EmbeddedTerminal({ stream, fallback, terminalId, requests, pipe }: {
  stream?: TerminalRenderPayload["stream"]
  fallback: string
  terminalId: string
  requests?: TerminalRequestBuffer
  pipe?: boolean
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const mount = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<Xterm | null>(null)
  const previous = useRef<Uint8Array>(new Uint8Array())

  useEffect(() => {
    const element = mount.current
    const viewport = viewportRef.current
    if (!element || !viewport) return undefined
    const fontSize = readInlinePixelSize(element, inlineTypographyNames.terminalFontSize, 14)
    const fontFamily = readInlineTypography(element, inlineTypographyNames.terminalFontFamily,
      '"Cascadia Mono", Consolas, monospace')
    const foreground = readInlineTypography(element, inlineTypographyNames.terminalForeground, "#b8b8b8")
    const instance = new Xterm({
      theme: { ...terminalTheme, foreground },
      fontFamily,
      fontSize, lineHeight: 1.42, cursorBlink: false,
      rows: 1,
      scrollback: 3000, convertEol: true,
      disableStdin: !requests || !terminalId,
    })
    const fit = new FitAddon()
    instance.loadAddon(fit)
    instance.open(element)
    xtermRef.current = instance
    previous.current = new Uint8Array()
    let fittedWidth = 0
    let fittedColumns = instance.cols
    let reportedColumns = 0
    let reportedRows = 0
    let contentFrame = 0
    const reportResize = () => {
      if (!requests || !terminalId) return
      // Content-driven horizontal expansion is purely visual. Never resize
      // the native PTY to a long output line's character count.
      const rows = instance.rows
      if (reportedColumns === fittedColumns && reportedRows === rows) return
      reportedColumns = fittedColumns
      reportedRows = rows
      requests.push({ type: "resize", terminalId, columns: fittedColumns, rows })
    }
    const availableWidth = () => {
      const styles = getComputedStyle(viewport)
      return Math.max(0, viewport.clientWidth
        - Number.parseFloat(styles.paddingLeft) - Number.parseFloat(styles.paddingRight))
    }
    const sizeToContent = () => {
      const width = availableWidth()
      if (width <= 0) return
      const screen = instance.element?.querySelector<HTMLElement>(".xterm-screen")
      const bounds = screen?.getBoundingClientRect()
      const cellHeight = bounds && bounds.height > 0 && instance.rows > 0
        ? bounds.height / instance.rows : fontSize * 1.42
      const cellWidth = bounds && bounds.width > 0 && instance.cols > 0
        ? bounds.width / instance.cols : 8.5
      const columns = Math.max(fittedColumns, terminalContentColumns(instance.buffer.active, instance.cols))
      if (instance.cols !== columns) instance.resize(columns, instance.rows)
      // A column resize may unwrap lines. Measure the resulting VT buffer,
      // not the original newline count, before sizing the vertical viewport.
      const rows = terminalContentRows(instance.buffer.active)
      if (instance.rows !== rows) instance.resize(instance.cols, rows)
      const contentWidth = Math.max(width, Math.ceil(columns * cellWidth + 1))
      if (element.style.width !== `${contentWidth}px`) element.style.width = `${contentWidth}px`
      const contentHeight = Math.ceil(rows * cellHeight)
      if (element.style.height !== `${contentHeight}px`) element.style.height = `${contentHeight}px`
      const styles = getComputedStyle(viewport)
      const borders = Number.parseFloat(styles.borderTopWidth) + Number.parseFloat(styles.borderBottomWidth)
      const insets = Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom) + borders
      const height = terminalViewportHeight(rows, cellHeight, insets)
      if (height > 0) {
        // On Windows the horizontal scrollbar can consume layout height.
        const scrollbar = Math.max(0, viewport.offsetHeight - viewport.clientHeight - borders)
        const sizedHeight = Math.min(360, height + scrollbar)
        if (viewport.style.height !== `${sizedHeight}px`) viewport.style.height = `${sizedHeight}px`
      }
      reportResize()
    }
    const fitViewport = () => {
      const width = availableWidth()
      if (width <= 0 || width === fittedWidth) return
      fittedWidth = width
      element.style.width = `${width}px`
      fit.fit()
      fittedColumns = instance.cols
      sizeToContent()
    }
    const scheduleToContent = () => {
      if (contentFrame) return
      contentFrame = requestAnimationFrame(() => {
        contentFrame = 0
        sizeToContent()
      })
    }
    const onInput = requests && terminalId ? instance.onData(data =>
      requests.push({ type: "input", terminalId, bytes: new TextEncoder().encode(data), source: "input" })) : undefined
    // Observe the outer width, never our own expanded inner terminal width.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fitViewport)
    observer?.observe(viewport)
    const frame = requestAnimationFrame(fitViewport)
    // Parse/resize at most once per frame while ANSI output is streaming.
    const onWrite = instance.onWriteParsed(scheduleToContent)
    return () => {
      cancelAnimationFrame(frame)
      if (contentFrame) cancelAnimationFrame(contentFrame)
      observer?.disconnect()
      onWrite.dispose()
      onInput?.dispose()
      xtermRef.current = null
      instance.dispose()
      previous.current = new Uint8Array()
    }
  }, [terminalId, requests])

  useEffect(() => {
    const instance = xtermRef.current
    if (!instance) return
    const raw = stream?.ansiBase64 ? decodeTerminalStream(stream.ansiBase64) : new TextEncoder().encode(fallback)
    const next = pipe ? pipeTerminalDisplayBytes(raw) : raw
    const delta = terminalStreamDelta(previous.current, next)
    if (delta.reset) instance.reset()
    if (delta.bytes.length) instance.write(delta.bytes)
    previous.current = next
  }, [stream?.ansiBase64, fallback, stream !== undefined, pipe])

  return <div ref={viewportRef} className="terminal-tool__viewport" role="region" aria-label="Terminal output">
    <div ref={mount} className="terminal-tool__canvas"/>
  </div>
}

function CopyTerminalText({ value, label, copyText }: {
  value: string; label: string; copyText?: (text: string) => Promise<void>
}) {
  const [copied, setCopied] = useCopyFeedback()
  const copy = async () => {
    try {
      if (copyText) await copyText(value)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(value)
      }
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return <button type="button" className="shell-tool__copy"
    title={copied ? "Đã sao chép" : label} aria-label={copied ? "Đã sao chép" : label}
    onClick={() => { void copy() }}>
    <Icon name={copied ? "check" : "copy"} size={14}/>
  </button>
}

type BatchCommandView = {
  index: number; command: string; terminalId: string; status: string
  pid: number | null; exitCode: number | null; logPath: string; done: boolean
  stream?: { ansiBase64: string; completed: boolean }; output: string; pipe: boolean
  seconds?: number
  userMessage?: string
  error?: unknown
}

/** Native timestamps are scoped to one process, unlike payload.seconds. */
function commandSeconds(record: Record<string, unknown>, done: boolean): number | undefined {
  const start = record.startedAtMs
  const end = done ? record.finishedAtMs : Date.now()
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0
    || typeof end !== "number" || !Number.isSafeInteger(end) || end < start) return undefined
  return Math.floor((end - start) / 1000)
}

/** Correlate each output by native command identity; array order is only for pending rows. */
export function terminalBatchCommands(payload: TerminalRenderPayload): BatchCommandView[] {
  const entries = Array.isArray(payload.result?.commands) ? payload.result.commands : []
  const nativeIds = payload.nativeCommands ?? []
  const requests = Array.isArray(payload.arguments.commands) ? payload.arguments.commands : []
  const count = Math.max(entries.length, requests.length)
  return Array.from({ length: count }, (_, index) => {
    const entry = entries[index]
    const record: Record<string, unknown> = entry && typeof entry === "object" && !Array.isArray(entry)
      ? entry as Record<string, unknown> : {}
    const allocation = nativeIds.some(nativeId => nativeId?.index !== undefined)
      ? nativeIds.find(nativeId => nativeId?.index === index) : nativeIds[index]
    const terminalId = str(allocation?.terminalId) || str(record.terminalId) || str(record.terminal_id)
      || str(payload.result?.terminalId)
      || (payload.action === "run" ? "" : str(payload.arguments.terminalId))
    // Failed process creation has no native identity. Never attach an adjacent
    // stream solely because its index matches a submitted command.
    const stream = payload.streams?.find(value => value.terminalId === terminalId)
    const pid = typeof record.pid === "number" && Number.isSafeInteger(record.pid) ? record.pid : null
    const code = record.exitCode ?? record.exit_code
    const exitCode = typeof code === "number" && Number.isSafeInteger(code) ? code : null
    const completed = stream?.completed === true
    const nativeStatus = str(record.status)
    // Nonzero exit codes belong to a successfully executed terminal command,
    // never to the tool's failure lifecycle or the shared completion sweep.
    const failed = nativeStatus === "failed" || nativeStatus === "killed"
    const status = nativeStatus === "stopped_by_user" ? "stopped_by_user"
      : failed ? nativeStatus === "killed" ? "killed" : "failed"
      : completed ? "completed" : nativeStatus || (record.running === false ? "completed" : "running")
    // Terminal completion follows the final native stream delivery receipt.
    const done = completed || failed || nativeStatus === "stopped_by_user" || record.running === false
    const nativeError = record.error
    const errorText = typeof nativeError === "string" ? nativeError
      : nativeError && typeof nativeError === "object" && "message" in nativeError
        ? str(nativeError.message) : ""
    return {
      index, command: str(record.command) || str(requests[index]),
      terminalId,
      status, done, pid, exitCode, logPath: str(record.logPath) || str(record.log_path),
      seconds: commandSeconds(record, done),
      ...(typeof record.userMessage === "string" ? { userMessage: record.userMessage } : {}),
      ...(nativeError === undefined || nativeError === null ? {} : { error: nativeError }),
      pipe: record.pty === false || payload.arguments.pty === false || payload.result?.pty === false,
      stream, output: str(record.ansiOutput) || str(record.output)
        || [str(record.stdout), str(record.stderr)].filter(Boolean).join("\n")
        || errorText,
    }
  })
}

function TerminalBatch({ payload, requests, copyText }: {
  payload: TerminalRenderPayload; requests?: TerminalRequestBuffer
  copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const commands = terminalBatchCommands(payload)
  if (payload.action === "run") {
    // Standalone renderTool callers also get one familiar terminal bubble per
    // command; the live ChatContainer splits these at its row boundary.
    return <div className="terminal-command-list">{commands.map(entry =>
      <TerminalCommand key={entry.index} requests={requests} copyText={copyText} payload={{
        action: "run",
        arguments: { command: entry.command, terminalId: entry.terminalId, pty: !entry.pipe },
        result: { terminalId: entry.terminalId, status: entry.status, output: entry.output,
          ...(entry.userMessage === undefined ? {} : { userMessage: entry.userMessage }),
          ...(entry.error === undefined ? {} : { error: entry.error }) },
        stream: entry.stream,
        success: payload.success && entry.status !== "failed" && entry.status !== "killed",
        error: payload.result === null ? payload.error : undefined,
        failureMessage: payload.failureMessage,
        status: payload.status === "running" && !entry.done
          ? "running" : payload.success === false && payload.result === null || entry.done
            ? "completed" : "running",
        commandView: true,
        finishEarly: payload.finishEarly,
        earlyFinishPendingResult: payload.earlyFinishPendingResult === true
          || payload.earlyFinishPendingResult === undefined && payload.result === null,
        seconds: entry.seconds ?? (commands.length === 1 && entry.done ? payload.seconds : undefined),
        approximateDuration: commands.length === 1 && entry.done && entry.seconds === undefined
          && typeof payload.seconds === "number",
      }}/>)}</div>
  }
  const completed = commands.filter(command => command.done).length
  const failed = commands.filter(command => command.status === "failed" || command.status === "killed").length
  const duration = typeof payload.seconds === "number" && Number.isFinite(payload.seconds)
    ? translate("tool.shell.duration", {
      action: translate(payload.status === "running" ? "tool.shell.running" : "tool.shell.finished"),
      seconds: payload.seconds }) : translate("tool.terminal.batch")
  return <section className="tool-row shell-tool terminal-run-tool terminal-batch-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} data-tool-default-collapsed="true" onClick={() => setExpanded(value => !value)}>
      <span className="tool-indicator" data-tool-icon="square-terminal"><Icon name="square-terminal" size={15}/></span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{duration}</span>
        <span className="shell-tool__detail">{translate("tool.terminal.commandsSummary", {
          count: commands.length, completed, failed: failed > 0
            ? translate("tool.terminal.failedCount", { failed }) : "" })}</span>
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble terminal-batch__commands">
      {commands.map(entry => {
        const output = entry.stream?.ansiBase64
          ? new TextDecoder().decode(decodeTerminalStream(entry.stream.ansiBase64)) : entry.output
        return <div className="terminal-batch__command" key={entry.terminalId || entry.index}>
          <div className="terminal-batch__meta">
            <span className="terminal-manager__command-id">{entry.terminalId || "…"}</span>
            <span className={`terminal-manager__status${entry.status === "running" ? " is-running" : ""}`}>{
              entry.status === "running" ? translate("tool.status.running")
              : entry.status === "completed" ? translate("tool.status.done")
              : entry.status === "failed" ? translate("tool.status.failed") : entry.status}</span>
            {entry.pid !== null && <span>PID {entry.pid}</span>}
            {entry.exitCode !== null && <span>Exit {entry.exitCode}</span>}
          </div>
          <div className="shell-tool__command-area">
            <CopyTerminalText value={entry.command} label="Sao chép lệnh" copyText={copyText}/>
            <pre className="shell-tool__command"><code>{entry.command || "(no command)"}</code></pre>
          </div>
          {entry.logPath && <div className="terminal-batch__log" title={entry.logPath}>Log: {entry.logPath}</div>}
          <div className="shell-tool__output-area">
            <CopyTerminalText value={output} label="Sao chép đầu ra" copyText={copyText}/>
            <EmbeddedTerminal stream={entry.stream} fallback={entry.output} terminalId="" pipe={entry.pipe}/>
          </div>
        </div>
      })}
    </div>}
  </section>
}

/** A command-scoped user intervention. The SDK never owns a native process,
 * creates a tool result, or converts an ordinary terminal kill into success.
 * Stay mounted after completion so the message remains inspectable. */
function TerminalFeedbackIcon() {
  // Original feedback action icon, from the user-provided Feedback(1).svg.
  // currentColor keeps hover/focus and dark-theme behavior unchanged.
  return <svg width="16" height="16" viewBox="0 0 42 42" aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M6.5 25.5v4c.016 2.812 1.344 2.375 2.328 1.531L14.5 25.91v2.59c0 2.43.56 3 3 3h9s5.209 6.125 5.25 6.084c.75.916 2.781.604 2.75-1.084v-5h3c2.45 0 3-.609 3-3v-15c0-2.4-.59-3-3-3h-10v-2c0-2.47-.46-3-3-3h-21c-2.36 0-3 .51-3 3v13c0 2.439.55 4 3 4zm25 3v4.721l-4-4.721h-9c-.75 0-1-.27-1-1v-13c0-.67.31-1 1-1h18c.689 0 1 .37 1 .94V27.5c0 .721-.359 1-1 1z"/>
  </svg>
}

function TerminalReviewFeedbackIcon() {
  // Exact silhouette from the user-provided Comment.svg, only for review.
  return <svg width="16" height="16" viewBox="0 0 42 42" aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M29.5 30.5h7c2.529 0 3-.529 3-3v-21c0-2.41-.59-3-3-3h-32c-2.47 0-3 .53-3 3v20.971c0 2.469.41 3.029 3 3.029h13s9.562 8.756 10.75 9.812c.422.375 1.281.172 1.25-.812zm-22-9h21v3h-21zm0-6h13v3h-13zm0-6h26v3h-26z"/>
  </svg>
}

export function TerminalFinishEarly({ terminalId, correlation, requests, unavailableReason,
  delivered = false, deliveredMessage }: {
  terminalId: string
  correlation?: NonNullable<TerminalRenderPayload["finishEarly"]>
  requests?: TerminalRequestBuffer
  unavailableReason?: string
  delivered?: boolean
  deliveredMessage?: string
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState("")
  const [pending, setPending] = useState(false)
  const [acceptedMessage, setAcceptedMessage] = useState<string | null>(null)
  const [failure, setFailure] = useState("")
  const [lockedReason, setLockedReason] = useState("")
  const [showReason, setShowReason] = useState(false)
  const submitting = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const accepted = delivered || acceptedMessage !== null
  const savedMessage = deliveredMessage ?? acceptedMessage ?? ""
  const reason = unavailableReason || lockedReason || (!correlation?.toolCallId || !requests
    ? translate("tool.terminal.feedbackNoSession") : "")
  // No actionable icon for a tool that cannot accept feedback. Once a dialog
  // is open, keep it mounted so an expiring Send disables confirmation in place.
  // An accepted message is always inspectable, including after a completed Send.
  const showTrigger = accepted || !reason

  useEffect(() => {
    if (!open || typeof document === "undefined") return
    const previouslyFocused = document.activeElement as HTMLElement | null
    if (accepted) closeButton.current?.focus()
    else textarea.current?.focus()
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setOpen(false) }
      if (event.key !== "Tab") return
      const modal = closeButton.current?.closest("[role=dialog]")
      const focusables = [...(modal?.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>(
        "button:not(:disabled), textarea:not(:disabled)") ?? [])]
      if (!focusables.length) return
      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus()
      }
    }
    document.addEventListener("keydown", handleKey)
    return () => {
      document.removeEventListener("keydown", handleKey)
      if (previouslyFocused?.isConnected) previouslyFocused.focus()
      else trigger.current?.focus()
    }
  }, [open])

  const submit = () => {
    if (submitting.current || accepted || reason || !correlation || !requests) return
    submitting.current = true
    setPending(true)
    setFailure("")
    // The consumer validates ownership/session/tool binding, not this UI.
    void Promise.resolve().then(() => requests.push({
      type: "finish_early", terminalId,
      toolCallId: correlation.toolCallId, ...(correlation.sendId ? { sendId: correlation.sendId } : {}),
      message,
    })).then(() => setAcceptedMessage(message), cause => {
      const description = cause instanceof Error ? cause.message
        : cause && typeof cause === "object" && "message" in cause
          ? String(cause.message) : String(cause)
      // A stale session/tool/result cannot be retried. Preserve the backend's
      // reason without pretending that the model received this message.
      if ((cause && typeof cause === "object" && "type" in cause && cause.type === "state_error")
        || /no longer active|already completed|no longer available/i.test(description))
        setLockedReason(description)
      else setFailure(description)
      submitting.current = false
    }).finally(() => setPending(false))
  }
  return <>
    {showTrigger && <button ref={trigger} type="button" className="terminal-finish-early__trigger"
        aria-label={translate(accepted ? "tool.terminal.feedbackView" : "tool.terminal.feedback")}
        title={translate(accepted ? "tool.terminal.feedbackView" : "tool.terminal.feedback")}
        aria-haspopup="dialog" aria-expanded={open}
        onClick={() => { setShowReason(false); setOpen(true) }}>
        {accepted ? <TerminalReviewFeedbackIcon/> : <TerminalFeedbackIcon/>}
    </button>}
    {open && typeof document !== "undefined" && createPortal(
      <div className="hh-chat-container terminal-finish-early__portal">
        <div className="terminal-finish-early__backdrop" onClick={event => {
          if (event.target === event.currentTarget) setOpen(false)
        }}>
          <section className="terminal-finish-early__dialog" role="dialog" aria-modal="true"
            aria-labelledby={`${id}-title`}>
            <header className="terminal-finish-early__header">
              <strong id={`${id}-title`}>{translate(accepted
                ? "tool.terminal.feedbackView" : "tool.terminal.feedbackTitle")}</strong>
              <button ref={closeButton} type="button" aria-label={translate("tool.terminal.feedbackClose")}
                className="terminal-finish-early__close" onClick={() => setOpen(false)}>
                <Icon name="close" size={17}/>
              </button>
            </header>
            <div className="terminal-finish-early__body">
              {accepted ? <p className="terminal-finish-early__saved">{savedMessage || translate("tool.terminal.feedbackEmpty")}</p>
                : <>
                  <label className="terminal-finish-early__label" htmlFor={`${id}-message`}>
                    {translate("tool.terminal.finishEarlyMessage")}
                  </label>
                  <textarea ref={textarea} id={`${id}-message`} className="terminal-finish-early__message"
                    value={message} maxLength={4096} rows={3} disabled={pending || Boolean(reason)}
                    placeholder={translate("tool.terminal.finishEarlyPlaceholder")}
                    onChange={event => setMessage(event.target.value)}/>
                  {failure && <p className="terminal-finish-early__error" role="alert">{failure}</p>}
                  {showReason && reason && <p id={`${id}-reason`} className="terminal-finish-early__reason"
                    role="status">{reason}</p>}
                </>}
            </div>
            <footer className="terminal-finish-early__footer">
              <button type="button" className="terminal-finish-early__cancel"
                onClick={() => setOpen(false)}>{translate("tool.terminal.feedbackClose")}</button>
              {!accepted && <div className="terminal-finish-early__confirm-group">
                <button type="button" className="terminal-finish-early__submit"
                  disabled={pending || Boolean(reason)} aria-disabled={pending || Boolean(reason)}
                  onClick={submit}>{pending ? translate("tool.terminal.finishEarlyPending")
                    : translate("tool.terminal.feedbackConfirm")}</button>
                {reason && <button type="button" className="terminal-finish-early__why"
                  aria-label={translate("tool.terminal.feedbackWhyDisabled")}
                  aria-expanded={showReason} aria-controls={`${id}-reason`}
                  title={translate("tool.terminal.feedbackWhyDisabled")}
                  onClick={() => setShowReason(value => !value)}>
                  <Icon name="info" size={17}/>
                </button>}
              </div>}
            </footer>
          </section>
        </div>
      </div>, document.body)}
  </>
}

function finishEarlyUnavailableReason(payload: TerminalRenderPayload, requests: TerminalRequestBuffer | undefined,
  terminalId: string, errorJson: string | null): string {
  if (!terminalId) return translate("tool.terminal.feedbackNoTerminal")
  if (payload.earlyFinishPendingResult === false
    || payload.earlyFinishPendingResult !== true && payload.result !== null)
    return translate("tool.terminal.feedbackResultDelivered")
  if (payload.stream?.completed === true || payload.status !== "running")
    return translate("tool.terminal.feedbackFinished")
  if (errorJson !== null) return translate("tool.terminal.feedbackFinished")
  if (!requests || !payload.finishEarly?.toolCallId)
    return translate("tool.terminal.feedbackNoSession")
  return ""
}

/** Original single-command presentation, also used by display-only batch children. */
function TerminalCommand({ payload, requests, copyText }: {
  payload: TerminalRenderPayload; requests?: TerminalRequestBuffer; copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const command = str(payload.arguments.command) ||
    (Array.isArray(payload.arguments.commands)
      ? payload.arguments.commands.filter((value): value is string => typeof value === "string").join("\n") : "")
  const result = payload.result ?? {}
  const errorJson = terminalErrorJson(payload)
  const output = str(result.ansiOutput) || str(result.output)
    || [str(result.stdout), str(result.stderr)].filter(Boolean).join("\n")
    || str(payload.failureMessage)
  const stream = payload.stream
  const copyOutput = errorJson ?? (stream ? new TextDecoder().decode(decodeTerminalStream(stream.ansiBase64)) : output)
  const terminalId = str(result.terminalId) || str(payload.arguments.terminalId)
  const isPipeRun = payload.action === "run"
    && (payload.arguments.pty === false || result.pty === false)
  const finishReason = isPipeRun ? finishEarlyUnavailableReason(payload, requests, terminalId, errorJson) : ""
  const elapsed = payload.seconds
  const duration = typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
    ? translate("tool.shell.duration", {
      action: translate(payload.status === "running" ? "tool.shell.running" : "tool.shell.finished"),
      seconds: payload.approximateDuration
        ? translate("tool.shell.approximate", { seconds: elapsed }) : elapsed })
    : translate(payload.status === "running" ? "tool.shell.running" : "tool.shell.finished")
  return <section className="tool-row shell-tool terminal-run-tool" data-expanded={expanded}>
    <div className="terminal-run-tool__header">
      <button type="button" className="tool-header shell-tool__summary"
        aria-expanded={expanded} onClick={() => setExpanded(value => !value)} title={command}>
        <span className="tool-indicator" data-tool-icon="square-terminal">
          <Icon name="square-terminal" size={15}/>
        </span>
        <span className="shell-tool__heading">
          <span className="tool-title shell-tool__name">{duration}</span>
          <span className="shell-tool__detail" title={command}>{command || "(no command)"}</span>
        </span>
      </button>
      {isPipeRun && <TerminalFinishEarly terminalId={terminalId} correlation={payload.finishEarly}
        requests={requests} unavailableReason={finishReason}
        delivered={result.status === "stopped_by_user"}
        deliveredMessage={typeof result.userMessage === "string" ? result.userMessage : undefined}/>}
      <button type="button" className="terminal-run-tool__disclosure"
        aria-expanded={expanded} data-tool-default-collapsed="true" aria-label={translate(expanded
          ? "tool.terminal.collapseOutput" : "tool.terminal.expandOutput")}
        onClick={() => setExpanded(value => !value)}>
        <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
      </button>
    </div>
    {expanded && <div className="shell-tool__bubble">
      <div className="shell-tool__command-area">
        <CopyTerminalText value={command} label="Sao chép lệnh" copyText={copyText}/>
        <pre className="shell-tool__command"><code>{command || "(no command)"}</code></pre>
      </div>
      <div className="shell-tool__output-area">
        <CopyTerminalText value={copyOutput} label="Sao chép đầu ra" copyText={copyText}/>
        {errorJson !== null
          ? <pre className="terminal-tool__error-json">{errorJson}</pre>
          : <EmbeddedTerminal stream={stream} fallback={output} terminalId={terminalId}
            requests={payload.commandView ? undefined : requests}
            pipe={payload.arguments.pty === false || result.pty === false}/>}
      </div>
    </div>}
  </section>
}

/** TerminalInput targets the one process owned by the exact terminalId.
 * The result acknowledges queueing; source text comes from original arguments.
 */
function TerminalInput({ payload, copyText }: {
  payload: TerminalRenderPayload; copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const terminalId = str(payload.arguments.terminalId) || str(payload.result?.terminalId)
  const text = str(payload.arguments.text)
  const errorJson = terminalErrorJson(payload)
  const queuedBytes = payload.result?.queuedBytes
  const bytes = typeof queuedBytes === "number" && Number.isSafeInteger(queuedBytes) && queuedBytes >= 0
    ? `${queuedBytes} bytes queued` : ""
  const target = terminalId
  return <section className="tool-row shell-tool terminal-input-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary" aria-expanded={expanded} data-tool-default-collapsed="true"
      onClick={() => setExpanded(value => !value)} title={target}>
      <span className="tool-indicator" data-tool-icon="keyboard"><Icon name="keyboard" size={15}/></span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{translate("tool.terminal.input")}</span>
        <span className="shell-tool__detail" title={target}>{target || "(no terminal ID)"}</span>
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble">
      <div className="shell-tool__command-area">
        <CopyTerminalText value={text} label="Sao chép đầu vào" copyText={copyText}/>
        <pre className="shell-tool__command"><code>{text || "(empty input)"}</code></pre>
      </div>
      {errorJson !== null && <div className="shell-tool__output-area">
        <CopyTerminalText value={errorJson} label="Sao chép lỗi" copyText={copyText}/>
        <pre className="terminal-tool__error-json">{errorJson}</pre>
      </div>}
      {bytes && <div className="terminal-input__receipt">{bytes}</div>}
    </div>}
  </section>
}

/** Terminal renders its remaining actions; transport/IPC are never accessed here. */
export function terminal(payload: TerminalRenderPayload, requests?: TerminalRequestBuffer,
  copyText?: (text: string) => Promise<void>) {
  if (payload.action === "input") return <TerminalInput payload={payload} copyText={copyText}/>
  if ((payload.action === "run" || payload.action === "write")
    && (payload.result?.batch === true || Array.isArray(payload.arguments.commands)))
    return <TerminalBatch payload={payload} requests={requests} copyText={copyText}/>
  if (payload.action === "run" || payload.action === "write")
    return <TerminalCommand payload={payload} requests={requests} copyText={copyText}/>
  const args = payload.arguments
  if (payload.action === "kill") return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={translate("tool.terminal.kill")} icon="square-x" subject={str(args.terminalId)}/>
  const result = payload.result ?? {}
  const id = str(args.terminalId) || str(result.terminalId)
  if (payload.action !== "resize")
    return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={translate("tool.terminal.title")} icon="square-terminal" subject={id || payload.action}/>

  return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={translate("tool.terminal.resize")} icon="maximize" subject={id || payload.action}
    outcome={`${int(result.columns ?? args.columns)} × ${int(result.rows ?? args.rows)}`}
    preview={<div className="tool-preview__path">{translate("tool.terminal.viewportUpdated")}</div>}>
    <div className="tool-terminal">
      {id && <div className="tool-technical">Terminal ID: {id}</div>}
      <div>Dimensions: {int(result.columns ?? args.columns)} columns × {int(result.rows ?? args.rows)} rows</div>
    </div>
  </ToolFrame>
}
