import { expect, test } from "bun:test"
import { parseTerminalOutput } from "../src/tools/terminal/ansi-screen.js"

const foreground = "#9ca3b0"
const rows = (value: string, options?: { columns?: number; rows?: number }) =>
  parseTerminalOutput(value, foreground, options).map((line) => line.text)

test("PowerShell PSReadLine rewrites the command in place instead of concatenating it", () => {
  const raw = [
    "\x1b[?9001h\x1b[?25l\x1b[2J\x1b[H",
    "PS D:\\tools>\x1b[1C",
    "\x1b[93mnpm \x1b[37minsta\x1b[97m\x1b[2m\x1b[3mll chalk\x1b[m",
    "\x1b[93m\x1b[1;14Hnpm \x1b[37minstall chalk\r\n",
    "\x1b[?25h",
  ].join("")
  const screen = rows(raw)
  expect(screen[0]).toBe("PS D:\\tools> npm install chalk")
  expect(screen.join("\n")).not.toContain("chalknpm")
})

test("carriage-return spinner redraws a single screen cell, not thousands of lines", () => {
  const spinner = Array.from({ length: 5000 }, (_, i) => "\r" + "|/-\\"[i % 4] + "\x1b[K").join("")
  const screen = rows("Installing\r" + spinner + "\r\x1b[Kdone\r\nadded 1 package\r\n")
  expect(screen).toEqual(["done", "added 1 package"])
  expect(screen).toHaveLength(2)
})

test("cursor movement, erase line, backspace, and absolute column replace existing cells", () => {
  expect(rows("abcdef\x1b[3DXYZ")).toEqual(["abcXYZ"])
  expect(rows("abcdef\rXY\x1b[K")).toEqual(["XY"])
  expect(rows("abc\bZ")).toEqual(["abZ"])
  expect(rows("abc\x1b[2GZ")).toEqual(["aZc"])
  expect(rows("line 1\r\nline 2\x1b[1A\r\x1b[2Kdone")).toEqual(["done", "line 2"])
})

test("color and attributes survive cursor-based replacement", () => {
  const rendered = parseTerminalOutput("\x1b[31mOLD\x1b[1G\x1b[32mNEW", foreground)
  expect(rendered[0]?.text).toBe("NEW")
  expect(rendered[0]?.chunks).toHaveLength(1)
  expect(rendered[0]?.chunks[0]?.fg.slot).toBe(2)
})

test("screen clear removes stale rows and window title/private modes stay invisible", () => {
  expect(rows("old\r\njunk\x1b[2J\x1b[H\x1b]0;hidden title\x07\x1b[?25lready"))
    .toEqual(["ready"])
})

test("user scrollback preserves all completed lines without a row limit", () => {
  const value = Array.from({ length: 2500 }, (_, index) => "line" + index + "\r\n").join("")
  const screen = rows(value)
  expect(screen.length).toBe(2500)
  expect(screen[0]).toBe("line0")
  expect(screen[512]).toBe("line512")
  expect(screen.at(-1)).toBe("line2499")
})

test("terminal width wraps printable output without creating duplicate characters", () => {
  expect(rows("abcdefghi", { columns: 4, rows: 3 })).toEqual(["abcd", "efgh", "i"])
  // Trailing spaces are stripped for presentation, but the cursor wraps
  // through the tab stop and cannot enter an infinite loop at the edge.
  expect(rows("abc\tX", { columns: 4, rows: 3 })).toEqual(["abc", "", "X"])
})
