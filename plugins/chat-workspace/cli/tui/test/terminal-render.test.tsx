/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { renderTool } from "../src/chat_container/container.public.js"
import { parseTerminalOutput } from "../src/tools/terminal/render_terminal.js"
import type { TerminalRenderPayload } from "../src/tools/terminal/types.js"
import { createChatContainer } from "../src/chat_container/index.js"
import { createChatRenderBuffer } from "../src/chat_container/buffers.public.js"

const id = "t-0123456789abcdef_p1234"
const cases: TerminalRenderPayload[] = [
  { action: "run", arguments: { action: "run", shell: "auto", command: "npm run dev" }, result: { terminalId: id, pid: 1234, status: "starting" }, success: true },
  { action: "write", arguments: { action: "write", terminalId: id, command: "echo next", stopBefore: true }, result: { bytes: 9 }, success: true },
  { action: "manager", arguments: { action: "manager", terminalId: id }, result: { commands: [{ commandId: "000001", command: "echo READY", status: "completed", finishReason: null }] }, success: true },
  { action: "status", arguments: { action: "status", terminalId: id }, result: { running: true, pid: 1234, exitCode: null }, success: true },
  { action: "list", arguments: {}, result: { terminals: [{ terminalId: id, running: true, status: "running", pid: 1234 }] }, success: true },
  { action: "kill", arguments: { action: "kill", terminalId: id }, result: { killed: true }, success: true },
]

test("Terminal renders the remaining actions without a resize tool", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {cases.map((item) => renderTool("Terminal", item))}
    </box>
  ), { width: 105, height: 75 })
  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    for (const name of ["Run", "Write", "Manager", "Status", "List", "Kill"])
      expect(frame).toContain(`Terminal ${name}`)
    expect(frame).toContain("READY")
    expect(frame).toContain("npm run dev")
    expect(frame).toContain("send Ctrl+C before command")
    expect(frame).not.toContain("\x1b")
  } finally {
    ui.renderer.destroy()
  }
})

test("Separate Terminal tools reuse the same renderer", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("TerminalRun", cases[0]!)}
      {renderTool("TerminalWrite", cases[1]!)}
      {renderTool("TerminalManager", cases[2]!)}
      {renderTool("TerminalStatus", cases[3]!)}
      {renderTool("TerminalList", cases[4]!)}
      {renderTool("TerminalKill", cases[5]!)}
    </box>
  ), { width: 105, height: 75 })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    for (const name of ["Run", "Write", "Manager", "Status", "List", "Kill"])
      expect(frame).toContain(`Terminal ${name}`)
  } finally { ui.renderer.destroy() }
})

test("Terminal renders command metadata and errors without inventing success", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("Terminal", { action: "manager", arguments: { terminalId: id }, result: { commands: [{ commandId: "000001", command: "bun test", status: "completed", finishReason: null }] }, success: true })}
      {renderTool("Terminal", { action: "run", arguments: { shell: "bash", command: "echo ok" }, result: null, success: false, failureMessage: "Shell executable not found" })}
    </box>
  ), { width: 100, height: 35 })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Terminal Manager")
    expect(frame).toContain("bun test")
    expect(frame).toContain("Shell executable not found")
  } finally { ui.renderer.destroy() }
})

test("TerminalRun and TerminalWrite embed read-only Ghostty output inside their tool bubbles", async () => {
  const ansi = Buffer.from("\x1b[31mFAIL\r\x1b[32mPASS\x1b[0m\r\nTiếng Việt\r\n")
  const payload = (action: "run" | "write", commandId: number): TerminalRenderPayload => ({
    action, arguments: { command: "bun test" },
    result: { terminalId: id, commandId }, success: true,
    stream: { ansiBase64: ansi.toString("base64"), completed: true },
  })
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("TerminalRun", payload("run", 1))}
      {renderTool("TerminalWrite", payload("write", 2))}
    </box>
  ), { width: 108, height: 56 })
  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("PASS")
    expect(frame).toContain("Tiếng Việt")
    expect(frame).toContain("Command completed")
    expect(frame).not.toContain("\x1b[31m")
    expect(ui.renderer.root.findDescendantById("hh-terminal-panel")).toBeUndefined()
  } finally { ui.renderer.destroy() }
})

test("a TerminalRun tool row paints incoming ANSI frames and completes without a second bubble", async () => {
  const row = { id: "live-tool-1", type: "tool" as const, name: "TerminalRun" as const,
    payload: {
      action: "run", arguments: { command: "bun test" },
      result: { terminalId: id, commandId: 1 }, success: true,
    } }
  const buffer = createChatRenderBuffer([row])
  const ui = await testRender(() => createChatContainer({
    renderBuffer: buffer,
    inputBuffer: { push() {} },
    requestBuffer: { push() {} },
  }), { width: 118, height: 55 })
  try {
    await ui.renderOnce()
    buffer.update(row.id, { ...row, payload: { ...row.payload, stream: {
      ansiBase64: Buffer.from("\x1b[32mLIVE_OUTPUT\x1b[0m").toString("base64"),
      completed: false,
    } } })
    await ui.renderOnce()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("LIVE_OUTPUT")
    expect(ui.captureCharFrame()).toContain("Streaming command output")
    buffer.update(row.id, { ...row, payload: { ...row.payload, stream: {
      ansiBase64: Buffer.from("\x1b[32mLIVE_OUTPUT\x1b[0m\r\nFINAL_OUTPUT").toString("base64"),
      completed: true,
    } } })
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("FINAL_OUTPUT")
    expect(frame).toContain("Command completed")
    expect(buffer.snapshot()).toHaveLength(1)
    expect(ui.renderer.root.findDescendantById("hh-terminal-panel")).toBeUndefined()
  } finally { ui.renderer.destroy() }
})

test("PTY display parser paints PSReadLine redraws once and collapses spinner history", () => {
  const ansiOutput = "\x1b[2J\x1b[HPS D:\\tools>\x1b[1C"
    + "\x1b[93mnpm install chalk\x1b[1;14Hnpm install chalk\r\n"
    + Array.from({ length: 300 }, (_, index) => "\r" + "|/-\\"[index % 4] + "\x1b[K").join("")
    + "\r\x1b[Kadded 1 package\r\nfound 0 vulnerabilities"
  const lines = parseTerminalOutput(ansiOutput, "#ffffff")
  const text = lines.flatMap(line => line.chunks.map(chunk => chunk.text)).join("\n")
  expect(text).toContain("npm install chalk")
  expect(text).not.toContain("chalknpm install chalk")
  expect(text).toContain("added 1 package")
  expect(text).toContain("found 0 vulnerabilities")
})

