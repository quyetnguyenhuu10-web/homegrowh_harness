import { RGBA } from "@opentui/core"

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
    lines.push({ text: plain, chunks, width: Math.max(1, Bun.stringWidth(plain)) })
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
