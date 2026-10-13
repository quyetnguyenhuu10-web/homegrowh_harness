import { RGBA } from "@opentui/core"
import { ansiSequence, applySgr, type AnsiOutputLine, type AnsiStyle } from "../shell/ansi.js"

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
    return lines[index]!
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
      if (cells[index] && !cells[index]!.continuation) cells[index]!.char += char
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
    while (length > 0 && (!cells[length - 1] || cells[length - 1]!.char === " ")) length--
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
