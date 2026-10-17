import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { createChatRenderBuffer } from "../src/chat_container/buffers.js"
import { ChatContainer } from "../src/chat_container/container.public.js"
import { createToolHandle } from "../src/chat_container/tool_handle.js"
import {
  decodeTerminalStream, terminalStreamDelta, terminalContentRows, terminalViewportHeight,
} from "../src/tools/terminal/render_terminal.js"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

function terminalBuffer(cursorLine: number, lines: readonly string[], baseY = 0) {
  return {
    baseY, cursorY: cursorLine - baseY, length: lines.length,
    getLine(index: number) {
      const value = lines[index]
      return value === undefined ? undefined : { translateToString: () => value }
    },
  }
}

test("embedded TerminalRun and TerminalWrite grow by parsed output rows up to a capped viewport", () => {
  expect(terminalContentRows(terminalBuffer(0, [""]))).toBe(1)
  expect(terminalContentRows(terminalBuffer(0, ["done"]))).toBe(1)
  expect(terminalContentRows(terminalBuffer(1, ["first", "second"]))).toBe(2)
  // A carriage-return progress update replaces characters on one row.
  expect(terminalContentRows(terminalBuffer(0, ["progress 100%"]))).toBe(1)
  // After a cursor-up operation the text below the cursor must remain visible.
  expect(terminalContentRows(terminalBuffer(0, ["rewritten", "last output"]))).toBe(2)
  // Wrapped lines are physical xterm buffer lines, not raw input newlines.
  expect(terminalContentRows(terminalBuffer(2, ["wrapped", "line", "tail"]))).toBe(3)
  expect(terminalContentRows(terminalBuffer(31, Array.from({ length: 40 }, (_, i) => String(i)), 20)))
    .toBe(14)
  expect(terminalViewportHeight(1, 20, 23)).toBe(43)
  expect(terminalViewportHeight(3, 20, 23)).toBe(83)
  expect(terminalViewportHeight(200, 20, 23)).toBe(303)
  expect(terminalViewportHeight(0, 20, 23)).toBe(0)
})

test("terminal height is driven by xterm's parsed buffer, never a fixed 280px bubble", () => {
  const css = readFileSync(resolve(import.meta.dir, "../src/tools/terminal/styles.css"), "utf8")
  const section = css.match(/\.hh-chat-container \.terminal-tool__viewport \{([^}]*)\}/)?.[1]
  expect(section).toContain("max-height: 360px")
  expect(section).not.toMatch(/height:\s*280px/)
  const source = readFileSync(resolve(import.meta.dir, "../src/tools/terminal/render_terminal.tsx"), "utf8")
  expect(source).toContain("instance.onWriteParsed(sizeToContent)")
  expect(source).toContain("terminalContentRows(instance.buffer.active)")
  expect(source).toContain("fit.fit()")
})

test("embedded terminal accepts exact ANSI/UTF-8 PTY bytes without flattening terminal controls", () => {
  const raw = new TextEncoder().encode("\x1b[1;32m✓ passed\x1b[0m\r\n\x1b[2K\x1b[1Gdone")
  const decoded = decodeTerminalStream(Buffer.from(raw).toString("base64"))
  expect(decoded).toEqual(raw)
  expect(decodeTerminalStream("not base64!")).toHaveLength(0)
  const incomplete = raw.subarray(0, 10)
  const append = terminalStreamDelta(incomplete, raw)
  expect(append.reset).toBe(false)
  expect(append.bytes).toEqual(raw.subarray(10))
  expect(terminalStreamDelta(raw, raw)).toEqual({ reset: false, bytes: new Uint8Array() })
  const trimmed = terminalStreamDelta(raw, raw.subarray(7))
  expect(trimmed.reset).toBe(true)
  expect(trimmed.bytes).toEqual(raw.subarray(7))
  const different = raw.slice()
  different[2] = 65
  expect(terminalStreamDelta(raw, different).reset).toBe(true)
})

test("TerminalRun and TerminalWrite handles accept repeated PTY frames on the same row", () => {
  const buffer = createChatRenderBuffer()
  const frames = "\x1b[92mRunning...\x1b[0m\r\n"
  const run = createToolHandle(buffer, {
    id: "terminal-run-1", type: "tool", name: "TerminalRun",
    payload: { action: "run", arguments: { command: "bun test", terminalId: "term-1" },
      result: { terminalId: "term-1", commandId: 1 }, success: true },
  }, 1000)
  const write = createToolHandle(buffer, {
    id: "terminal-write-1", type: "tool", name: "TerminalWrite",
    payload: { action: "write", arguments: { command: "echo ready", terminalId: "term-1" },
      result: { terminalId: "term-1", commandId: 2 }, success: true },
  }, 1000)
  expect(run.update({ stream: { ansiBase64: btoa(frames), completed: false } })).toBe(true)
  expect(write.update({ stream: { ansiBase64: btoa(frames), completed: false } })).toBe(true)
  expect(run.update({ stream: { ansiBase64: btoa(frames + "\x1b[32m5 pass\x1b[0m\r\n"), completed: false } })).toBe(true)
  expect(buffer.snapshot()).toHaveLength(2)
  expect(run.finish({ stream: { ansiBase64: btoa(frames + "done\r\n"), completed: true } }, 3500)).toBe(true)
  expect(write.finish({ stream: { ansiBase64: btoa(frames + "done\r\n"), completed: true } }, 3500)).toBe(true)
  const html = renderToStaticMarkup(<ChatContainer renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  expect(html.match(/Ran for 2s/g)).toHaveLength(2)
  expect(html).not.toContain("Running for")
  expect(html).not.toContain("done")
  expect(html).not.toContain("tool-failure")
  expect(buffer.snapshot()[0]).toMatchObject({ id: "terminal-run-1",
    payload: { stream: { completed: true } } })
  expect(buffer.snapshot()[1]).toMatchObject({ id: "terminal-write-1",
    payload: { stream: { completed: true } } })
})
