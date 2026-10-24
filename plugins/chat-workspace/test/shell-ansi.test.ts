import { expect, test } from "bun:test"
import { parseAnsiOutput } from "../../../package/chat-workspace/src/presentation/tools/shell/ansi.js"

const esc = "\x1b"
const plain = (source: string) => parseAnsiOutput(source).map(
  (line) => line.map((chunk) => chunk.text).join(""),
).join("\n")

test("Shell keeps SGR colors and style across lines; reset restores default", () => {
  const output = `normal ${esc}[32mgreen\ncontinued${esc}[0m reset`
  const rows = parseAnsiOutput(output)
  expect(rows.length).toBe(2)
  expect(rows[0]?.map((chunk) => chunk.text).join("")).toBe("normal green")
  expect(rows[1]?.map((chunk) => chunk.text).join("")).toBe("continued reset")
  expect(rows[0]?.[0]?.style.color).toBe("rgb(184, 184, 184)")
  expect(rows[0]?.[1]?.style.color).not.toBe(rows[0]?.[0]?.style.color)
  expect(rows[1]?.[0]?.style.color).toBe(rows[0]?.[1]?.style.color)
  expect(rows[1]?.[1]?.style.color).toBe("rgb(184, 184, 184)")
})

test("Shell accepts 16, 256, 24-bit colors and text attributes", () => {
  const rows = parseAnsiOutput(`${esc}[91mred ${esc}[38;5;45mcyan ${esc}[1;4;38;2;255;120;0mhot${esc}[0m done`)
  expect(rows.length).toBe(1)
  expect(rows[0]?.map((s) => s.text).join("")).toBe("red cyan hot done")
  expect(rows[0]?.[0]?.style.color).not.toBe(rows[0]?.[1]?.style.color)
  expect(rows[0]?.[1]?.style.color).not.toBe(rows[0]?.[2]?.style.color)
  expect(rows[0]?.[2]?.style.fontWeight).toBe(700)
  expect(rows[0]?.[2]?.style.textDecoration).toBe("underline")
  expect(rows[0]?.[3]?.style.fontWeight).toBeUndefined()
})

test("Shell drops cursor commands and OSC links, preserving safe plain text", () => {
  const output = `Hello${esc}[2K${esc}]8;;https://example.com\x07 click${esc}]8;;\x07!\r\nnext\n`
  expect(plain(output)).toBe("Hello click!\nnext")
  expect(plain("")).toBe("")
  expect(plain("abc\rdef")).toBe("abc\ndef")
})

test("Shell honors backgrounds and inverse without returning escape control characters", () => {
  const output = `${esc}[44;97mwhite on blue${esc}[7m inverse${esc}[0m default`
  const row = parseAnsiOutput(output)[0]!
  expect(row.map((chunk) => chunk.text).join("")).toBe("white on blue inverse default")
  expect(row[0]?.style.backgroundColor).toBeDefined()
  expect(row[1]?.style.backgroundColor).toBeDefined()
  expect(row[2]?.style.backgroundColor).toBeUndefined()
  expect(JSON.stringify(row)).not.toContain("\\u001b")
})
