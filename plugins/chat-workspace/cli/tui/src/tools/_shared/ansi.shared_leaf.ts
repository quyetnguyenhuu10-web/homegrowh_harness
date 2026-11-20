// @shared-leaf-reason: Shell and Terminal renderers both consume the same ANSI
// SGR parser, tokenizer and style types. The standalone VT snapshot parser also
// needs those exact primitives without importing a JSX renderer module.
// @shared-leaf-alternatives: A Terminal renderer-owned VT parser made parser-only
// consumers import the UI leaf, while duplicating ANSI token/color handling
// could diverge shell and terminal output interpretation.
import { RGBA } from "@opentui/core"
import stringWidth from "string-width"

export interface AnsiOutputLine {
  text: string
  chunks: AnsiChunk[]
  width: number
}

export type AnsiStyle = {
  fg: RGBA
  bg?: RGBA
  bold: boolean
  italic: boolean
  underline: boolean
  dim: boolean
  inverse: boolean
  strikethrough: boolean
}
type AnsiChunk = AnsiStyle & { text: string }

// Parse terminal SGR styles, not terminal cursor movement/control sequences.
const esc = String.fromCharCode(27)
const bel = String.fromCharCode(7)
export const ansiSequence = new RegExp(
  String.raw`${esc}\[[0-?]*[ -/]*[@-~]|${esc}\][^${bel}${esc}]*(?:${bel}|${esc}\\|$)|${esc}[@-_]`,
  "g",
)

export function applySgr(sequenceText: string, state: AnsiStyle, defaultFg: RGBA): void {
  const params = sequenceText.slice(2, -1).split(";").map((value) => value === "" ? 0 : Number(value))
  for (let index = 0; index < params.length; index++) {
    const code = params[index]
    if (code === 0) {
      state.fg = defaultFg
      state.bg = undefined
      state.bold = false
      state.italic = false
      state.underline = false
      state.dim = false
      state.inverse = false
      state.strikethrough = false
    } else if (code === 1) state.bold = true
    else if (code === 2) state.dim = true
    else if (code === 3) state.italic = true
    else if (code === 4) state.underline = true
    else if (code === 7) state.inverse = true
    else if (code === 9) state.strikethrough = true
    else if (code === 22) { state.bold = false; state.dim = false }
    else if (code === 23) state.italic = false
    else if (code === 24) state.underline = false
    else if (code === 27) state.inverse = false
    else if (code === 29) state.strikethrough = false
    else if (code === 39) state.fg = defaultFg
    else if (code === 49) state.bg = undefined
    else if (code >= 30 && code <= 37) state.fg = RGBA.fromIndex(code - 30)
    else if (code >= 90 && code <= 97) state.fg = RGBA.fromIndex(code - 90 + 8)
    else if (code >= 40 && code <= 47) state.bg = RGBA.fromIndex(code - 40)
    else if (code >= 100 && code <= 107) state.bg = RGBA.fromIndex(code - 100 + 8)
    else if (code === 38 || code === 48) {
      const mode = params[index + 1]
      let color: RGBA | undefined
      if (mode === 5 && Number.isInteger(params[index + 2]) && params[index + 2] >= 0 && params[index + 2] <= 255) {
        color = RGBA.fromIndex(params[index + 2])
        index += 2
      } else if (mode === 2 && params.slice(index + 2, index + 5).length === 3
        && params.slice(index + 2, index + 5).every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) {
        color = RGBA.fromInts(params[index + 2], params[index + 3], params[index + 4])
        index += 4
      }
      if (color) {
        if (code === 38) state.fg = color
        else state.bg = color
      }
    }
  }
}

/** Convert ANSI SGR into OpenTUI styled text, preserving colors across newline boundaries. */
export function parseAnsiOutput(output: string, foreground: string): AnsiOutputLine[] {
  if (!output) return []
  const defaultFg = RGBA.fromHex(foreground)
  const state: AnsiStyle = {
    fg: defaultFg, bold: false, italic: false, underline: false,
    dim: false, inverse: false, strikethrough: false,
  }
  const lines: AnsiOutputLine[] = []
  let chunks: AnsiChunk[] = []
  let plain = ""
  const finishLine = () => {
    lines.push({ text: plain, chunks, width: Math.max(1, stringWidth(plain)) })
    chunks = []
    plain = ""
  }
  const append = (raw: string) => {
    let visible = ""
    for (const char of raw.replace(/\r\n?/g, "\n")) {
      const code = char.charCodeAt(0)
      if (char === "\n" || char === "\t" || (code >= 32 && code !== 127)) visible += char
    }
    const parts = visible.split("\n")
    parts.forEach((part, index) => {
      if (index > 0) finishLine()
      if (!part) return
      plain += part
      chunks.push({ text: part, ...state })
    })
  }
  let end = 0
  for (const match of output.matchAll(ansiSequence)) {
    append(output.slice(end, match.index))
    if (match[0].startsWith("\x1b[") && match[0].endsWith("m")) {
      applySgr(match[0], state, defaultFg)
    }
    end = match.index + match[0].length
  }
  append(output.slice(end))
  finishLine()
  if (lines.length > 1 && lines.at(-1)?.text === "") lines.pop()
  return lines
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
    const width = Math.max(0, Math.min(2, stringWidth(char)))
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
    result.push({ text: plain, chunks, width: Math.max(1, stringWidth(plain)) })
  }
  while (result.length > 1 && result.at(-1)?.text === "") result.pop()
  return result
}
