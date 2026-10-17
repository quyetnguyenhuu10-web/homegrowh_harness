import { useEffect, useRef, useState } from "react"
import { Terminal as Xterm } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { Icon } from "../../icons.js"
import { ToolFrame } from "../presentation.shared_leaf.js"
import type { TerminalRequestBuffer } from "../../chat_container/types.js"
import type { TerminalRenderPayload } from "./types.js"
// oxlint-disable-next-line import/no-unassigned-import -- xterm CSS
import "@xterm/xterm/css/xterm.css"
// oxlint-disable-next-line import/no-unassigned-import -- terminal viewport CSS
import "./styles.css"

const str = (v: unknown): string => typeof v === "string" ? v : ""
const int = (v: unknown): string => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : "?"
const MAX_EMBEDDED_TERMINAL_ROWS = 14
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
function EmbeddedTerminal({ stream, fallback, terminalId, requests }: {
  stream?: TerminalRenderPayload["stream"]
  fallback: string
  terminalId: string
  requests?: TerminalRequestBuffer
}) {
  const mount = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<Xterm | null>(null)
  const previous = useRef<Uint8Array>(new Uint8Array())

  useEffect(() => {
    const element = mount.current
    if (!element) return undefined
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
    const sizeToContent = () => {
      if (element.clientWidth <= 0) return
      const screenHeight = instance.element?.querySelector<HTMLElement>(".xterm-screen")
        ?.getBoundingClientRect().height ?? 0
      const cellHeight = screenHeight > 0 && instance.rows > 0
        ? screenHeight / instance.rows : FALLBACK_CELL_HEIGHT
      const styles = getComputedStyle(element)
      const insets = Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom)
        + Number.parseFloat(styles.borderTopWidth) + Number.parseFloat(styles.borderBottomWidth)
      const height = terminalViewportHeight(terminalContentRows(instance.buffer.active), cellHeight, insets)
      if (height > 0 && element.style.height !== `${height}px`)
        element.style.height = `${height}px`
    }
    const fitViewport = () => {
      if (element.clientWidth <= 0 || element.clientHeight <= 0) return
      fit.fit()
      sizeToContent()
    }
    const onInput = requests && terminalId ? instance.onData(data =>
      requests.push({ type: "input", terminalId, bytes: new TextEncoder().encode(data), source: "input" })) : undefined
    const onResize = requests && terminalId ? instance.onResize(({ cols, rows }) => {
      if (cols > 0 && rows > 0) requests.push({ type: "resize", terminalId, columns: cols, rows })
    }) : undefined
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fitViewport)
    observer?.observe(element)
    const frame = requestAnimationFrame(fitViewport)
    // Runs after VT parsing, including progress bars and cursor rewrites.
    const onWrite = instance.onWriteParsed(sizeToContent)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      onWrite.dispose()
      onInput?.dispose()
      onResize?.dispose()
      xtermRef.current = null
      instance.dispose()
      previous.current = new Uint8Array()
    }
  }, [terminalId, requests])

  useEffect(() => {
    const instance = xtermRef.current
    if (!instance) return
    const next = stream ? decodeTerminalStream(stream.ansiBase64) : new TextEncoder().encode(fallback)
    const delta = terminalStreamDelta(previous.current, next)
    if (delta.reset) instance.reset()
    if (delta.bytes.length) instance.write(delta.bytes)
    previous.current = next
  }, [stream?.ansiBase64, fallback, stream !== undefined])

  return <div ref={mount} className="terminal-tool__viewport" role="region" aria-label="Terminal output"/>
}

function CopyTerminalText({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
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

/** TerminalRun and TerminalWrite share one compact command/result presentation. */
function TerminalCommand({ payload, requests }: { payload: TerminalRenderPayload; requests?: TerminalRequestBuffer }) {
  const [expanded, setExpanded] = useState(false)
  const command = str(payload.arguments.command)
  const result = payload.result ?? {}
  const output = str(result.ansiOutput) || str(result.output)
  const stream = payload.stream
  const copyOutput = stream ? new TextDecoder().decode(decodeTerminalStream(stream.ansiBase64)) : output
  const terminalId = str(result.terminalId) || str(payload.arguments.terminalId)
  const elapsed = payload.seconds
  const duration = typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
    ? `${payload.status === "running" ? "Running" : "Ran"} for ${elapsed}s` : "Ran"
  return <section className="tool-row shell-tool terminal-run-tool"
    data-expanded={expanded}>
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
        <CopyTerminalText value={command} label="Sao chép lệnh"/>
        <pre className="shell-tool__command"><code>{command || "(no command)"}</code></pre>
      </div>
      <div className="shell-tool__output-area">
        <CopyTerminalText value={copyOutput} label="Sao chép đầu ra"/>
        <EmbeddedTerminal stream={stream} fallback={output} terminalId={terminalId} requests={requests}/>
      </div>
    </div>}
  </section>
}

/** Terminal renders its remaining actions; transport/IPC are never accessed here. */
export function terminal(payload: TerminalRenderPayload, requests?: TerminalRequestBuffer) {
  if (payload.action === "run" || payload.action === "write")
    return <TerminalCommand payload={payload} requests={requests}/>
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
