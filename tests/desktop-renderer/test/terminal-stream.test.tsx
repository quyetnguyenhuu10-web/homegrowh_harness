import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { afterAll, beforeAll, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createToolHandle } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_handle.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const previousLocale = getLocale()
beforeAll(() => setLocale("en"))
afterAll(() => setLocale(previousLocale))
import {
  decodeTerminalStream, terminalStreamDelta, terminalContentRows, terminalContentColumns, terminalViewportHeight,
  pipeTerminalDisplayBytes,
} from "../../../package/chat-ui-react/src/presentation/tools/terminal/render_terminal.js"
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

test("terminal logical width joins wrapped VT rows while retaining carriage-return updates", () => {
  const wrapped = [
    { text: "abcdefgh", isWrapped: false },
    { text: "ijklmnop", isWrapped: true },
    { text: "qr", isWrapped: true },
    { text: "ok", isWrapped: false },
  ]
  const buffer = { length: wrapped.length, getLine(index: number) {
    const row = wrapped[index]
    return row && { isWrapped: row.isWrapped, getTrimmedLength: () => row.text.length,
      translateToString: () => row.text }
  } }
  expect(terminalContentColumns(buffer, 8)).toBe(18)
  expect(terminalContentColumns({ length: 1, getLine() {
    return { isWrapped: false, getTrimmedLength: () => 3, translateToString: () => "new" }
  } }, 80)).toBe(3)
  expect(terminalContentColumns({ length: 1, getLine() {
    return { isWrapped: false, getTrimmedLength: () => 1400, translateToString: () => "x".repeat(1400) }
  } }, 1400)).toBe(1024)
})

test("terminal height is driven by xterm's parsed buffer, never a fixed 280px bubble", () => {
  const css = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/terminal/styles.css"), "utf8")
  const section = css.match(/\.hh-chat-container \.terminal-tool__viewport \{([^}]*)\}/)?.[1]
  expect(section).toContain("max-height: 360px")
  expect(section).toContain("overflow-x: auto")
  expect(section).toContain("overflow-y: auto")
  expect(section).toContain("overscroll-behavior-y: contain")
  expect(css).toMatch(/\.terminal-run-tool \.shell-tool__command \{[^}]*white-space: pre;[^}]*overflow-x: auto;/)
  expect(section).not.toMatch(/height:\s*280px/)
  // xterm.css defaults its scroll viewport to black; any surplus height would show
  // up as a dark strip at the bottom of our #242424 terminal bubble.
  expect(css).toMatch(/\.terminal-tool__viewport \.xterm \.xterm-viewport \{[^}]*overflow-y: scroll;[^}]*scrollbar-width: thin;/)
  const source = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/terminal/render_terminal.tsx"), "utf8")
  expect(source).toContain("instance.onWriteParsed(scheduleToContent)")
  expect(source).toContain("terminalContentColumns(instance.buffer.active, instance.cols)")
  expect(source).toContain("observer?.observe(viewport)")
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

test("non-PTY ANSI preserves color and output, but ignores unpaired OpenTUI alternate-screen probes", () => {
  const probes = "\x1b[s\x1b[6n\x1b[H\x1b[?1049h\x1b[?25l\x1b[>4;1m"
    + "\x1b]10;?\x07\x1b]1337;Capabilities\x1b\\\x1bP+q4d73\x1b\\"
    + "\x1b_Gi=31337,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\"
  const text = "\x1b[32m✔ tests passed\x1b[0m\r\n" + probes.repeat(12)
    + "Verification semantic: 27/28 checks passed\n"
  const raw = new TextEncoder().encode(text)
  const displayed = pipeTerminalDisplayBytes(raw)
  const visibleText = new TextDecoder().decode(displayed)
  expect(visibleText).toBe("\x1b[32m✔ tests passed\x1b[0m\r\n"
    + "Verification semantic: 27/28 checks passed\n")
  expect(raw).toEqual(new TextEncoder().encode(text))
  expect(new TextDecoder().decode(raw)).toContain("\x1b[?1049h")
  expect(visibleText).not.toContain("\x1b[?1049h")
  expect(visibleText).not.toContain("\x1b[H")
  expect(visibleText).not.toContain("Capabilities")
  // In real output the Host publishes cumulative snapshots. Display-only
  // projection must still produce the correct appended VT delta.
  const first = pipeTerminalDisplayBytes(raw.subarray(0, 30))
  const diff = terminalStreamDelta(first, displayed)
  expect(diff.reset).toBe(false)
  expect([...first, ...diff.bytes]).toEqual([...displayed])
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
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  expect(html.match(/Ran command for 2s/g)).toHaveLength(2)
  expect(html).not.toContain("Running command for")
  expect(html).not.toContain("done")
  expect(html).not.toContain("tool-failure")
  expect(buffer.snapshot()[0]).toMatchObject({ id: "terminal-run-1",
    payload: { stream: { completed: true } } })
  expect(buffer.snapshot()[1]).toMatchObject({ id: "terminal-write-1",
    payload: { stream: { completed: true } } })
})
