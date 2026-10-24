import { useEffect, useRef, useState } from "react"
import { Terminal as Xterm } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { Icon } from "../../icons.js"
import { useCopyFeedback } from "../../copy_feedback.js"
import { ToolFrame } from "../presentation.shared_leaf.js"
import type { TerminalRequestBuffer } from "../../chat_container/types.js"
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
const FALLBACK_CELL_HEIGHT = 14 * 1.42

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
    const instance = new Xterm({
      theme: terminalTheme,
      fontFamily: '"Cascadia Mono", Consolas, monospace',
      fontSize: 14, lineHeight: 1.42, cursorBlink: false,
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
        ? bounds.height / instance.rows : FALLBACK_CELL_HEIGHT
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
  index: number; command: string; commandId: number | null; terminalId: string; status: string
  pid: number | null; exitCode: number | null; logPath: string; done: boolean
  stream?: { ansiBase64: string; completed: boolean }; output: string; pipe: boolean
  error?: unknown
}

/** Correlate each output by native command identity; array order is only for pending rows. */
export function terminalBatchCommands(payload: TerminalRenderPayload): BatchCommandView[] {
  const entries = Array.isArray(payload.result?.commands) ? payload.result.commands : []
  const requests = Array.isArray(payload.arguments.commands) ? payload.arguments.commands : []
  const count = Math.max(entries.length, requests.length)
  return Array.from({ length: count }, (_, index) => {
    const entry = entries[index]
    const record: Record<string, unknown> = entry && typeof entry === "object" && !Array.isArray(entry)
      ? entry as Record<string, unknown> : {}
    const id = record.commandId ?? record.command_id
    const commandId = typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null
    const terminalId = str(record.terminalId) || str(record.terminal_id)
      || str(payload.result?.terminalId) || str(payload.arguments.terminalId)
    // Failed process creation has no native identity. Never attach an adjacent
    // stream solely because its index matches a submitted command.
    const stream = commandId === null ? undefined : payload.streams?.find(value =>
      value.commandId === commandId && value.terminalId === terminalId)
    const pid = typeof record.pid === "number" && Number.isSafeInteger(record.pid) ? record.pid : null
    const code = record.exitCode ?? record.exit_code
    const exitCode = typeof code === "number" && Number.isSafeInteger(code) ? code : null
    const completed = stream?.completed === true
    const nativeStatus = str(record.status)
    const failed = nativeStatus === "failed" || nativeStatus === "killed"
      || (exitCode !== null && exitCode !== 0 && (completed || record.running === false))
    const status = failed ? nativeStatus === "killed" ? "killed" : "failed"
      : completed ? "completed" : nativeStatus || (record.running === false ? "completed" : "running")
    // Terminal completion follows the final native stream delivery receipt.
    const done = completed || (commandId === null && failed)
    const nativeError = record.error
    const errorText = typeof nativeError === "string" ? nativeError
      : nativeError && typeof nativeError === "object" && "message" in nativeError
        ? str(nativeError.message) : ""
    return {
      index, command: str(record.command) || str(requests[index]), commandId,
      terminalId,
      status, done, pid, exitCode, logPath: str(record.logPath) || str(record.log_path),
      ...(nativeError === undefined || nativeError === null ? {} : { error: nativeError }),
      pipe: record.pty === false || payload.arguments.pty === false || payload.result?.pty === false,
      stream, output: str(record.ansiOutput) || str(record.output)
        || [str(record.stdout), str(record.stderr)].filter(Boolean).join("\n")
        || errorText,
    }
  })
}

function TerminalBatch({ payload, copyText }: {
  payload: TerminalRenderPayload; copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const commands = terminalBatchCommands(payload)
  if (payload.action === "run") {
    // Standalone renderTool callers also get one familiar terminal bubble per
    // command; the live ChatContainer splits these at its row boundary.
    return <div className="terminal-command-list">{commands.map(entry =>
      <TerminalCommand key={entry.index} copyText={copyText} payload={{
        action: "run",
        arguments: { command: entry.command, terminalId: entry.terminalId, pty: !entry.pipe },
        result: { terminalId: entry.terminalId, output: entry.output,
          ...(entry.error === undefined ? {} : { error: entry.error }) },
        stream: entry.stream,
        success: payload.success && entry.status !== "failed" && entry.status !== "killed",
        error: payload.result === null ? payload.error : undefined,
        failureMessage: payload.failureMessage,
        status: payload.success === false && payload.result === null || entry.done
          ? "completed" : "running",
        commandView: true,
        seconds: payload.seconds,
      }}/>)}</div>
  }
  const completed = commands.filter(command => command.done).length
  const failed = commands.filter(command => command.status === "failed" || command.status === "killed").length
  const duration = typeof payload.seconds === "number" && Number.isFinite(payload.seconds)
    ? `${payload.status === "running" ? "Running" : "Ran"} for ${payload.seconds}s` : "Terminal batch"
  return <section className="tool-row shell-tool terminal-run-tool terminal-batch-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span className="tool-indicator" data-tool-icon="square-terminal"><Icon name="square-terminal" size={15}/></span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{duration}</span>
        <span className="shell-tool__detail">{commands.length} commands · {completed}/{commands.length} done{failed > 0 ? ` · ${failed} failed` : ""}</span>
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble terminal-batch__commands">
      {commands.map(entry => {
        const output = entry.stream?.ansiBase64
          ? new TextDecoder().decode(decodeTerminalStream(entry.stream.ansiBase64)) : entry.output
        return <div className="terminal-batch__command" key={entry.commandId ?? entry.index}>
          <div className="terminal-batch__meta">
            <span className="terminal-manager__command-id">#{entry.commandId ?? "…"}</span>
            <span className={`terminal-manager__status${entry.status === "running" ? " is-running" : ""}`}>{entry.status}</span>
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
  const elapsed = payload.seconds
  const duration = typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
    ? `${payload.status === "running" ? "Running" : "Ran"} for ${elapsed}s` : "Ran"
  return <section className="tool-row shell-tool terminal-run-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}
      title={command}>
      <span className="tool-indicator" data-tool-icon="square-terminal">
        <Icon name="square-terminal" size={15}/>
      </span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{duration}</span>
        {!expanded && <span className="shell-tool__detail" title={command}>{command || "(no command)"}</span>}
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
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

/** TerminalInput targets one exact native command. The result only acknowledges
 * queueing bytes; the submitted text is displayed from the original arguments.
 */
function TerminalInput({ payload, copyText }: {
  payload: TerminalRenderPayload; copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const terminalId = str(payload.arguments.terminalId) || str(payload.result?.terminalId)
  const rawId = payload.arguments.commandId ?? payload.result?.commandId
  const commandId = typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
    ? String(rawId) : str(rawId)
  const text = str(payload.arguments.text)
  const errorJson = terminalErrorJson(payload)
  const queuedBytes = payload.result?.queuedBytes
  const bytes = typeof queuedBytes === "number" && Number.isSafeInteger(queuedBytes) && queuedBytes >= 0
    ? `${queuedBytes} bytes queued` : ""
  const target = [terminalId, commandId ? `#${commandId}` : ""].filter(Boolean).join(" · ")
  return <section className="tool-row shell-tool terminal-input-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)} title={target}>
      <span className="tool-indicator" data-tool-icon="keyboard"><Icon name="keyboard" size={15}/></span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">Input terminal</span>
        <span className="shell-tool__detail" title={target}>{target || "(no command ID)"}</span>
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
    return <TerminalBatch payload={payload} copyText={copyText}/>
  if (payload.action === "run" || payload.action === "write")
    return <TerminalCommand payload={payload} requests={requests} copyText={copyText}/>
  const args = payload.arguments
  if (payload.action === "kill") return <ToolFrame title="Kill" icon="square-x" subject={str(args.terminalId)}/>
  const result = payload.result ?? {}
  const id = str(args.terminalId) || str(result.terminalId)
  if (payload.action !== "resize")
    return <ToolFrame title="Terminal" icon="square-terminal" subject={id || payload.action}/>

  return <ToolFrame title="Resize terminal" icon="maximize" subject={id || payload.action}
    outcome={`${int(result.columns ?? args.columns)} × ${int(result.rows ?? args.rows)}`}
    preview={<div className="tool-preview__path">Terminal viewport updated</div>}>
    <div className="tool-terminal">
      {id && <div className="tool-technical">Terminal ID: {id}</div>}
      <div>Dimensions: {int(result.columns ?? args.columns)} columns × {int(result.rows ?? args.rows)} rows</div>
    </div>
  </ToolFrame>
}
