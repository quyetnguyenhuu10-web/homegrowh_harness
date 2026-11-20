import type { CSSProperties } from "react"
import type { AnsiLine } from "./ansi.contract.js";


/** Browser-only adaptation of the SGR parser and contrast softening in TUI/shell. */
type Color = readonly [number, number, number]
type AnsiState = {
  fg: Color
  bg?: Color
  bold: boolean
  italic: boolean
  underline: boolean
  dim: boolean
  inverse: boolean
  strikethrough: boolean
}
export type { AnsiText } from "./ansi.contract.js";
export type { AnsiLine } from "./ansi.contract.js";

const DEFAULT_FG: Color = [184, 184, 184]
const SURFACE: Color = [36, 36, 36]
const PALETTE: readonly Color[] = [
  [12,12,12], [197,15,31], [19,161,14], [193,156,0],
  [0,55,218], [136,23,152], [58,150,221], [204,204,204],
  [118,118,118], [231,72,86], [22,198,12], [249,241,165],
  [59,120,255], [180,0,158], [97,214,214], [242,242,242],
]
const esc = "\x1b"
const bel = "\x07"
const sequence = new RegExp(
  String.raw`${esc}\[[0-?]*[ -/]*[@-~]|${esc}\][^${bel}${esc}]*(?:${bel}|${esc}\\|$)|${esc}[@-_]`, "g",
)
const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
const css = (color: Color): string => `rgb(${color.join(", ")})`
const equal = (a: Color, b: Color) => a.every((n, i) => n === b[i])
const blend = (a: Color, b: Color, amount: number): Color =>
  [clamp(a[0] * (1 - amount) + b[0] * amount),
    clamp(a[1] * (1 - amount) + b[1] * amount),
    clamp(a[2] * (1 - amount) + b[2] * amount)]
const luminance = ([r,g,b]: Color) => {
  const f = (v: number) => {
    const n = v / 255
    return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4
  }
  return f(r) * .2126 + f(g) * .7152 + f(b) * .0722
}
const contrast = (a: Color, b: Color) => {
  const x = luminance(a), y = luminance(b)
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05)
}
const ansiColor = (n: number): Color => {
  if (n < 16) return PALETTE[n] ?? DEFAULT_FG
  if (n < 232) {
    const v = n - 16
    const levels = [0, 95, 135, 175, 215, 255]
    return [levels[Math.floor(v / 36)], levels[Math.floor((v % 36) / 6)], levels[v % 6]]
  }
  const gray = 8 + (n - 232) * 10
  return [gray, gray, gray]
}

/** Equivalent to TUI softenAnsiStyle: retain hue, temper intensity, enforce readable contrast. */
function soften(fg: Color, bg: Color | undefined): { color: Color; background?: Color } {
  const background = bg ? blend(bg, SURFACE, .8) : undefined
  const surface = background ?? SURFACE
  if (equal(fg, DEFAULT_FG) && !bg) return { color: DEFAULT_FG }
  let color = equal(fg, DEFAULT_FG) ? fg : blend(fg, DEFAULT_FG, .72)
  if (contrast(color, surface) < 4.5) {
    const target: Color = contrast(DEFAULT_FG, surface) >= 4.5 ? DEFAULT_FG : [255,255,255]
    let low = 0, high = 1
    for (let i = 0; i < 10; i++) {
      const middle = (low + high) / 2
      if (contrast(blend(color, target, middle), surface) >= 4.5) high = middle
      else low = middle
    }
    color = blend(color, target, high)
  }
  return { color, background }
}

const defaults = (): AnsiState => ({
  fg: DEFAULT_FG, bold: false, italic: false, underline: false,
  dim: false, inverse: false, strikethrough: false,
})
function applySgr(raw: string, state: AnsiState) {
  const values = raw.slice(2, -1).split(";").map((s) => s === "" ? 0 : Number(s))
  for (let i = 0; i < values.length; i++) {
    const n = values[i]
    if (n === 0) Object.assign(state, defaults(), { bg: undefined })
    else if (n === 1) state.bold = true
    else if (n === 2) state.dim = true
    else if (n === 3) state.italic = true
    else if (n === 4) state.underline = true
    else if (n === 7) state.inverse = true
    else if (n === 9) state.strikethrough = true
    else if (n === 22) { state.bold = false; state.dim = false }
    else if (n === 23) state.italic = false
    else if (n === 24) state.underline = false
    else if (n === 27) state.inverse = false
    else if (n === 29) state.strikethrough = false
    else if (n === 39) state.fg = DEFAULT_FG
    else if (n === 49) state.bg = undefined
    else if (n >= 30 && n <= 37) state.fg = ansiColor(n - 30)
    else if (n >= 90 && n <= 97) state.fg = ansiColor(n - 90 + 8)
    else if (n >= 40 && n <= 47) state.bg = ansiColor(n - 40)
    else if (n >= 100 && n <= 107) state.bg = ansiColor(n - 100 + 8)
    else if (n === 38 || n === 48) {
      const mode = values[i + 1]
      let color: Color | undefined
      if (mode === 5 && Number.isInteger(values[i + 2]) && values[i + 2] >= 0 && values[i + 2] <= 255) {
        color = ansiColor(values[i + 2])
        i += 2
      } else if (mode === 2 && values.slice(i + 2, i + 5).length === 3 &&
        values.slice(i + 2, i + 5).every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
        color = [values[i + 2], values[i + 3], values[i + 4]]
        i += 4
      }
      if (color) {
        if (n === 38) state.fg = color
        else state.bg = color
      }
    }
  }
}
function styleOf(state: AnsiState): CSSProperties {
  const fg = state.inverse ? state.bg ?? SURFACE : state.fg
  const bg = state.inverse ? state.fg : state.bg
  const colors = soften(fg, bg)
  return {
    color: css(colors.color),
    ...(colors.background ? { backgroundColor: css(colors.background) } : {}),
    ...(state.bold ? { fontWeight: 700 } : {}),
    ...(state.italic ? { fontStyle: "italic" } : {}),
    ...(state.dim ? { opacity: .75 } : {}),
    ...(state.underline || state.strikethrough ? {
      textDecoration: [state.underline ? "underline" : "", state.strikethrough ? "line-through" : ""].filter(Boolean).join(" "),
    } : {}),
  }
}

/** Ignore control/cursor sequences, preserve SGR styling across line boundaries. */
export function parseAnsiOutput(output: string): AnsiLine[] {
  if (!output) return []
  const state = defaults()
  let current: AnsiLine = []
  const lines: AnsiLine[] = [current]
  const append = (raw: string) => {
    const visible = Array.from(raw.replace(/\r\n?/g, "\n")).filter((char) => {
      const n = char.charCodeAt(0)
      return char === "\n" || char === "\t" || (n >= 32 && n !== 127)
    }).join("")
    visible.split("\n").forEach((part, i) => {
      if (i > 0) { current = []; lines.push(current) }
      if (part) current.push({ text: part, style: styleOf(state) })
    })
  }
  let end = 0
  for (const match of output.matchAll(sequence)) {
    append(output.slice(end, match.index))
    if (match[0].startsWith("\x1b[") && match[0].endsWith("m")) applySgr(match[0], state)
    end = match.index + match[0].length
  }
  append(output.slice(end))
  if (lines.length > 1 && lines.at(-1)?.length === 0) lines.pop()
  return lines
}
