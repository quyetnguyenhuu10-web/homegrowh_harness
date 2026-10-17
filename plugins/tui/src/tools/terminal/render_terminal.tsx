/** @jsxImportSource @opentui/solid */

import { EmbeddedTerminalRenderable, RGBA, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { extend, type JSX } from "@opentui/solid"
import { For, Show, createEffect, createSignal } from "solid-js"

import { parseAnsiOutput } from "../_shared/ansi.shared_leaf.js"
import { softenAnsiStyle } from "../_shared/palette.shared_leaf.js"
import { ansiSequence, applySgr, type AnsiOutputLine, type AnsiStyle } from "../_shared/ansi.shared_leaf.js"
import type { TerminalAction, TerminalRenderPayload } from "./types.js"

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    hh_command_output: typeof EmbeddedTerminalRenderable
  }
}
// Native Ghostty renderer handles ANSI/OSC, carriage returns, cursor redraws
// and full color. No custom spinner parser and no terminal input channel.
extend({ hh_command_output: EmbeddedTerminalRenderable })

function CommandOutput(props: { ansiBase64: string }) {
  let emulator: EmbeddedTerminalRenderable | undefined
  let applied: Uint8Array = new Uint8Array(0)
  const apply = (next: Buffer) => {
    if (!emulator || next.equals(applied)) return
    if (next.length >= applied.length && next.subarray(0, applied.length).equals(applied)) {
      emulator.write(next.subarray(applied.length))
    } else {
      // Database windows can discard older bytes. Reset Ghostty state before
      // replaying the current window; never append a stale view to another.
      emulator.write("\x1bc")
      emulator.write(next)
    }
    applied = next
  }
  const attach = (instance: EmbeddedTerminalRenderable) => {
    emulator = instance
    apply(Buffer.from(props.ansiBase64, "base64"))
  }
  createEffect(() => { apply(Buffer.from(props.ansiBase64, "base64")) })
  return <box width="100%" height={10} flexShrink={0}>
    <hh_command_output width="100%" height="100%" ref={attach}
      selectable={true} maxScrollback={2000} />
  </box>
}

const theme = {
  title: "#e8ecf4",
  text: "#9ca3b0",
  dim: "#6b7280",
  warning: "#d6ad60",
  error: "#ff4757",
  border: "#2a3038",
  surface: "#0b0d10",
} as const

const divider = {
  topLeft: "─", topRight: "─", bottomLeft: "─", bottomRight: "─",
  horizontal: "─", vertical: " ", topT: "─", bottomT: "─",
  leftT: "─", rightT: "─", cross: "─",
} as const

const actions: readonly TerminalAction[] = ["run", "write", "manager", "status", "list", "resize", "kill"]

function field(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function identifier(value: unknown): string {
  const id = field(value)
  return id.length > 22 ? `${id.slice(0, 18)}…` : id
}

function displayInput(text: string): string {
  return text.replace(/\r/g, "\\r").replace(/\0/g, "\\0").split(String.fromCharCode(27)).join("\\x1b")
}

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  return oneLine.length > 55 ? `${oneLine.slice(0, 55)}…` : oneLine
}

function detail(value: string, label: string): JSX.Element {
  return <text fg={theme.text} wrapMode="word">{label}: {value}</text>
}

/** Scrollable, ANSI-aware snapshot; does not consume output or talk to IPC. */
function contentPane(value: string, interpretAnsi: boolean): JSX.Element {
  const [scrollVersion, setScrollVersion] = createSignal(0)
  let scroller: ScrollBoxRenderable | undefined
  const content = interpretAnsi ? value : displayInput(value)
  const neutral = RGBA.fromHex(theme.text)
  const surface = RGBA.fromHex(theme.surface)
  const lines = (interpretAnsi
    ? parseTerminalOutput(content, theme.text)
    : parseAnsiOutput(content, theme.text)).map((line) => ({
    ...line,
    chunks: line.chunks.map((chunk) => ({
      ...chunk,
      ...softenAnsiStyle(chunk.fg, chunk.bg, neutral, surface),
    })),
  }))
  const width = Math.max(1, ...lines.map((line) => line.width))
  const height = Math.min(12, Math.max(1, lines.length))
  const wheel = (event: MouseEvent) => {
    if (!scroller || !event.scroll) return
    const direction = event.scroll.direction
    if (event.modifiers.shift || direction === "left" || direction === "right") {
      const step = direction === "up" || direction === "left" ? -4 : 4
      scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.viewport.width, scroller.scrollLeft + step))
    } else {
      const step = direction === "up" ? -1 : 1
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.viewport.height, scroller.scrollTop + step))
    }
    setScrollVersion((current) => current + 1)
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <box width="100%" flexDirection="column">
      <box width="100%" height={1} border={["top"]} borderColor={theme.border} customBorderChars={divider} />
      <Show when={lines.length === 0}><text fg={theme.dim}>(empty)</text></Show>
      <Show when={lines.length > 0}>
        <scrollbox
          ref={(instance: ScrollBoxRenderable) => { scroller = instance }}
          width="100%"
          height={height}
          scrollX={true}
          scrollY={true}
          focusable={true}
          onMouseScroll={wheel}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{ visible: false }}
          contentOptions={{ width, minWidth: width, flexShrink: 0, flexDirection: "column" }}
        >
          <For each={lines}>{(line) => (
            <text width={width} fg={theme.text} wrapMode="none">
              <For each={line.chunks}>{(chunk) => (
                <span style={{ fg: chunk.fg, bg: chunk.bg, bold: chunk.bold, dim: chunk.dim,
                  italic: chunk.italic, underline: chunk.underline, inverse: chunk.inverse,
                  strikethrough: chunk.strikethrough }}>{chunk.text}</span>
              )}</For>
            </text>
          )}</For>
        </scrollbox>
      </Show>
      <Show when={scrollVersion() > 0 && lines.length > height}>
        <text fg={theme.dim}>scroll output</text>
      </Show>
      <box width="100%" height={1} border={["bottom"]} borderColor={theme.border} customBorderChars={divider} />
    </box>
  )
}

function actionDescription(payload: TerminalRenderPayload): string {
  const args = payload.arguments
  const result = payload.result
  switch (payload.action) {
    case "run":
      return `Run · ${preview(field(args.command))} · ${identifier(result?.terminalId) || "new session"}`
    case "write":
      return `Write${args.stopBefore !== false ? " (Ctrl+C)" : ""} · ${preview(field(args.command)) || "command"}`
    case "manager":
      return `Manager · ${Array.isArray(result?.commands) ? result.commands.length : 0} commands`
    case "status":
      return `Status · ${result?.running === true ? "running" : result?.running === false ? "exited" : "unknown"}`
    case "list":
      return `List · ${Array.isArray(result?.terminals) ? result.terminals.length : "?"} terminals`
    case "resize":
      return `Resize · ${integer(args.columns) ?? "?"} × ${integer(args.rows) ?? "?"}`
    case "kill":
      return "Kill · terminal process"
    default:
      return `Unknown action · ${payload.action || "(missing)"}`
  }
}

/** One visual language, six distinct action bodies; all values come from persisted tool events. */
export function terminal(payload: TerminalRenderPayload): JSX.Element {
  const [expanded, setExpanded] = createSignal(true)
  const args = payload.arguments
  const result = payload.result
  const action = payload.action
  const valid = actions.some((item) => item === action)
  const terminalId = field(args.terminalId) || field(result?.terminalId)
  const hasBody = action === "run" || action === "write" || action === "manager" || action === "status"
    || action === "list" || action === "resize" || action === "kill"
  const listed = Array.isArray(result?.terminals)
    ? result.terminals.filter((entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === "object" && !Array.isArray(entry))
    : []
  const toggle = () => { if (hasBody && payload.success) setExpanded((before) => !before) }

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1} onMouseUp={toggle}>
        <text fg={payload.success ? theme.title : theme.error}>
          {payload.success ? (hasBody ? (expanded() ? "▾" : "▸") : "•") : "×"}
        </text>
        <text fg={payload.success ? theme.text : theme.error}>Terminal</text>
        <text fg={payload.success ? theme.text : theme.error} wrapMode="none">{actionDescription(payload)}</text>
      </box>
      <Show when={!payload.success}>
        <text paddingLeft={2} fg={theme.error}>⎿  {payload.failureMessage || "Terminal operation failed"}</text>
      </Show>
      <Show when={payload.success && !valid}>
        <text paddingLeft={2} fg={theme.error}>Unsupported Terminal action</text>
      </Show>
      <Show when={payload.success && hasBody && expanded()}>
        <box width="100%" paddingLeft={2} flexDirection="column">
          <Show when={terminalId.length > 0}>{detail(terminalId, "terminalId")}</Show>
          <Show when={action === "run"}>
            {detail(field(result?.status) || "starting", "state")}
            {detail(field(args.shell) || "auto", "requested shell")}
            <Show when={integer(result?.pid) !== null}>{detail(String(result?.pid), "PID")}</Show>
            <Show when={field(args.workdir).length > 0}>{detail(field(args.workdir), "workdir")}</Show>
            <Show when={integer(args.columns) !== null || integer(args.rows) !== null}>
              {detail(`${integer(args.columns) ?? 120} × ${integer(args.rows) ?? 30}`, "dimensions")}
            </Show>
            <Show when={Array.isArray(args.argv)}>
              {detail(Array.isArray(args.argv) ? args.argv.filter((item): item is string => typeof item === "string").join(" ") || "(empty)" : "", "argv")}
            </Show>
            <Show when={field(args.command).length > 0}>{detail(field(args.command), "initial command")}</Show>
          </Show>
          <Show when={action === "write"}>
            <Show when={args.stopBefore !== false}>{detail("send Ctrl+C before command", "stopBefore")}</Show>
            <Show when={integer(result?.bytes) !== null}>{detail(String(result?.bytes), "bytes sent")}</Show>
            <Show when={field(args.command).length > 0}>
              <text fg={theme.dim}>command</text>
              {contentPane(field(args.command), false)}
            </Show>
          </Show>
          <Show when={action === "manager"}>
            <For each={Array.isArray(result?.commands) ? result.commands : []}>{(entry) => (
              <text fg={theme.text} wrapMode="word">{JSON.stringify(entry)}</text>
            )}</For>
          </Show>
          <Show when={(action === "run" || action === "write") && payload.stream !== undefined}>
            <Show when={payload.stream?.ansiBase64}>
              <CommandOutput ansiBase64={payload.stream?.ansiBase64 ?? ""}/>
            </Show>
            <text fg={theme.dim}>{payload.stream?.completed ? "Command completed" : "Streaming command output"}</text>
          </Show>
          <Show when={field(result?.logPath).length > 0}>
            {detail(field(result?.logPath), "command log")}
          </Show>
          <Show when={action === "status"}>
            {detail(result?.running === true ? "running" : result?.running === false ? "exited" : "unknown", "process")}
            <Show when={integer(result?.pid) !== null}>{detail(String(result?.pid), "PID")}</Show>
            <Show when={integer(result?.exitCode) !== null}>{detail(String(result?.exitCode), "exit code")}</Show>
          </Show>
          <Show when={action === "list"}>
            <Show when={listed.length === 0}><text fg={theme.dim}>(no terminals in this conversation)</text></Show>
            <For each={listed}>{(entry) => (
              <text fg={theme.text} wrapMode="word">
                {field(entry.terminalId)} · {field(entry.status) || "unknown"} · PID {integer(entry.pid) ?? "?"}
              </text>
            )}</For>
          </Show>
          <Show when={action === "resize"}>
            {detail(`${integer(result?.columns) ?? integer(args.columns) ?? "?"} × ${integer(result?.rows) ?? integer(args.rows) ?? "?"}`, "dimensions")}
          </Show>
          <Show when={action === "kill"}>
            {detail(result?.killed === true ? "terminated" : "no confirmation", "process")}
          </Show>
        </box>
      </Show>
    </box>
  )
}


/** Internal ANSI/VT snapshot projection for render_terminal; not a second rendering owner. */
type Cell = { char: string; style: AnsiStyle; continuation?: boolean }

// Rendering only: the original ANSI/PTY bytes stay untouched in Session and DB.
// Retain every completed output line for the user's scrollback. Repeated
// CR/cursor-based redraws modify the existing screen cells, not history rows.
// The tool UI viewport height is independent of this retained history.
const MAX_COLUMNS = 2048
const MAX_SCREEN_ROWS = 200

export function parseTerminalOutput(
  output: string,
  foreground: string,
  options: { columns?: number; rows?: number } = {},
): AnsiOutputLine[] {
  if (!output) return []
  const defaultFg = RGBA.fromHex(foreground)
  const style: AnsiStyle = {
    fg: defaultFg, bold: false, italic: false, underline: false,
    dim: false, inverse: false, strikethrough: false,
  }
  const columns = Number.isInteger(options.columns) && options.columns! > 0
    ? Math.min(MAX_COLUMNS, options.columns!) : 120
  const height = Number.isInteger(options.rows) && options.rows! > 0
    ? Math.min(MAX_SCREEN_ROWS, options.rows!) : 30
  const lines: Cell[][] = [[]]
  let top = 0
  let row = 0
  let col = 0
  let saved: { row: number; col: number } | null = null
  let wrapPending = false

  const atRow = (index: number): Cell[] => {
    while (lines.length <= index) lines.push([])
    return lines[index]
  }
  const scroll = () => {
    if (row >= top + height) top = row - height + 1
  }
  const position = (newRow: number, newCol: number) => {
    row = Math.max(top, Math.min(top + height - 1, newRow))
    col = Math.max(0, Math.min(columns - 1, newCol))
    wrapPending = false
  }
  const blank = (): Cell => ({ char: " ", style: { ...style } })
  const pad = (cells: Cell[], until: number) => {
    while (cells.length < until) cells.push(blank())
  }
  const carriage = () => { col = 0; wrapPending = false }
  const newline = () => {
    row += 1
    col = 0
    wrapPending = false
    atRow(row)
    scroll()
  }
  const eraseLine = (mode: number) => {
    const cells = atRow(row)
    if (mode === 2) cells.length = 0
    else if (mode === 1) {
      pad(cells, col + 1)
      for (let index = 0; index <= col; index++) cells[index] = blank()
    } else cells.length = Math.min(cells.length, col)
  }
  const eraseScreen = (mode: number) => {
    if (mode === 3) {
      // ED 3 clears scrollback; keep only the current screen.
      if (top) {
        const removed = top
        lines.splice(0, removed)
        row -= removed
        if (saved) saved.row -= removed
        top = 0
        if (saved && saved.row < 0) saved = null
      }
      return
    }
    if (mode === 2) {
      for (let index = top; index < top + height; index++) {
        if (index < lines.length) lines[index] = []
      }
      return
    }
    eraseLine(mode === 1 ? 1 : 0)
    const start = mode === 1 ? top : row + 1
    const end = mode === 1 ? row : Math.min(top + height, lines.length)
    for (let index = start; index < end; index++) lines[index] = []
  }
  const put = (char: string) => {
    const width = Math.max(0, Math.min(2, Bun.stringWidth(char)))
    if (width === 0) {
      const cells = atRow(row)
      const index = Math.max(0, col - 1)
      const cell = cells[index]
      if (cell && !cell.continuation) cell.char += char
      return
    }
    if (wrapPending || col + width > columns) newline()
    const cells = atRow(row)
    pad(cells, col)
    cells[col] = { char, style: { ...style } }
    if (width === 2) cells[col + 1] = { char: "", style: { ...style }, continuation: true }
    col += width
    if (col >= columns) {
      col = columns - 1
      wrapPending = true
    }
  }
  const text = (part: string) => {
    for (const char of part) {
      if (char === "\r") carriage()
      else if (char === "\n") newline()
      else if (char === "\b") { col = Math.max(0, col - 1); wrapPending = false }
      else if (char === "\t") {
        // A fixed-column cursor reports columns - 1 while wrap is pending.
        // Iterate a bounded number of cells rather than waiting for col to
        // reach the tab stop (which would loop forever at the right edge).
        const spaces = 8 - col % 8
        for (let index = 0; index < spaces; index++) put(" ")
      } else if (char.charCodeAt(0) >= 32 && char !== "\x7f") put(char)
    }
  }
  const csi = (token: string) => {
    const command = token.at(-1)!
    const args = token.slice(2, -1)
    // Ignore private-mode queries (e.g. ?25l / ?1049h) and unsupported CSI.
    if (!/^[\d;]*$/.test(args)) return
    const numbers = args.split(";").map(v => Number(v || 0))
    const count = Math.max(1, numbers[0] || 1)
    const v = (index: number, fallback = 1) => numbers[index] || fallback
    switch (command) {
      case "m": applySgr(token, style, defaultFg); break
      case "H": case "f": position(top + v(0) - 1, v(1) - 1); break
      case "G": position(row, v(0) - 1); break
      case "d": position(top + v(0) - 1, col); break
      case "A": position(row - count, col); break
      case "B": position(row + count, col); break
      case "C": position(row, col + count); break
      case "D": position(row, col - count); break
      case "E": position(row + count, 0); break
      case "F": position(row - count, 0); break
      case "K": eraseLine(numbers[0] || 0); break
      case "J": eraseScreen(numbers[0] || 0); break
      case "X": {
        const cells = atRow(row)
        pad(cells, Math.min(columns, col + count))
        for (let i = col; i < Math.min(columns, col + count); i++) cells[i] = blank()
        break
      }
      case "P": atRow(row).splice(col, count); break
      case "@": {
        const cells = atRow(row)
        pad(cells, col)
        cells.splice(col, 0, ...Array.from({ length: Math.min(count, columns) }, blank))
        cells.length = Math.min(cells.length, columns)
        break
      }
      case "s": saved = { row, col }; break
      case "u": if (saved) position(saved.row, saved.col); break
    }
  }

  let end = 0
  // Use the shared ANSI tokenizer/SGR palette, but interpret VT cursor/erase
  // sequences here. OSC window titles and private modes remain non-visible.
  for (const match of output.matchAll(ansiSequence)) {
    text(output.slice(end, match.index))
    const token = match[0]
    if (token.startsWith("\x1b[")) csi(token)
    else if (token === "\x1b7") saved = { row, col }
    else if (token === "\x1b8" && saved) position(saved.row, saved.col)
    end = match.index + token.length
  }
  text(output.slice(end))

  const result: AnsiOutputLine[] = []
  for (const cells of lines) {
    // Trim only truly empty trailing cells, preserving displayed whitespace.
    let length = cells.length
    while (length > 0 && (!cells[length - 1] || cells[length - 1].char === " ")) length--
    const chunks: AnsiOutputLine["chunks"] = []
    let plain = ""
    for (let index = 0; index < length; index++) {
      const cell = cells[index] ?? blank()
      if (cell.continuation) continue
      const chunk = chunks.at(-1)
      const current = cell.style
      if (chunk && chunk.fg.equals(current.fg)
        && ((chunk.bg && current.bg && chunk.bg.equals(current.bg)) || (!chunk.bg && !current.bg))
        && chunk.bold === current.bold && chunk.italic === current.italic
        && chunk.underline === current.underline && chunk.dim === current.dim
        && chunk.inverse === current.inverse && chunk.strikethrough === current.strikethrough) {
        chunk.text += cell.char
      } else chunks.push({ text: cell.char, ...current })
      plain += cell.char
    }
    result.push({ text: plain, chunks, width: Math.max(1, Bun.stringWidth(plain)) })
  }
  while (result.length > 1 && result.at(-1)?.text === "") result.pop()
  return result
}
