/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { renderTool } from "../src/tool_renderer.js"
import type { TerminalRenderPayload } from "../src/tools/terminal/types.js"

const id = "t-0123456789abcdef_p1234"
const cases: TerminalRenderPayload[] = [
  { action: "run", arguments: { action: "run", shell: "auto", command: "npm run dev" }, result: { terminalId: id, pid: 1234, status: "starting" }, success: true },
  { action: "write", arguments: { action: "write", terminalId: id, command: "echo next", stopBefore: true }, result: { bytes: 9 }, success: true },
  { action: "read", arguments: { action: "read", terminalId: id, cursor: 0, limit: 32768 }, result: { cursor: 16, baseCursor: 0, truncated: false, ansiOutput: "\x1b[32mREADY\x1b[0m" }, success: true },
  { action: "status", arguments: { action: "status", terminalId: id }, result: { running: true, pid: 1234, exitCode: null }, success: true },
  { action: "list", arguments: {}, result: { terminals: [{ terminalId: id, running: true, status: "running", pid: 1234 }] }, success: true },
  { action: "resize", arguments: { action: "resize", terminalId: id, columns: 100, rows: 30 }, result: { columns: 100, rows: 30 }, success: true },
  { action: "kill", arguments: { action: "kill", terminalId: id }, result: { killed: true }, success: true },
]

test("Terminal renders list and legacy resize alongside the other actions", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {cases.map((item) => renderTool("Terminal", item))}
    </box>
  ), { width: 105, height: 75 })
  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    for (const name of ["Run", "Write", "Read", "Status", "List", "Resize", "Kill"])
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
      {renderTool("TerminalRead", cases[2]!)}
      {renderTool("TerminalStatus", cases[3]!)}
      {renderTool("TerminalList", cases[4]!)}
      {renderTool("TerminalResize", cases[5]!)}
      {renderTool("TerminalKill", cases[6]!)}
    </box>
  ), { width: 105, height: 75 })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    for (const name of ["Run", "Write", "Read", "Status", "List", "Resize", "Kill"])
      expect(frame).toContain(`Terminal ${name}`)
  } finally { ui.renderer.destroy() }
})

test("Terminal renders read truncation and errors without inventing success", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("Terminal", { action: "read", arguments: { cursor: 0 }, result: { truncated: true, baseCursor: 100, cursor: 104, output: "after truncation" }, success: true })}
      {renderTool("Terminal", { action: "run", arguments: { shell: "bash", command: "echo ok" }, result: null, success: false, failureMessage: "Shell executable not found" })}
    </box>
  ), { width: 100, height: 35 })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Output truncated")
    expect(frame).toContain("after truncation")
    expect(frame).toContain("Shell executable not found")
  } finally { ui.renderer.destroy() }
})

test("TerminalRead paints PSReadLine redraws once and collapses spinner history", async () => {
  const ansiOutput = "\x1b[2J\x1b[HPS D:\\tools>\x1b[1C"
    + "\x1b[93mnpm install chalk\x1b[1;14Hnpm install chalk\r\n"
    + Array.from({ length: 300 }, (_, index) => "\r" + "|/-\\"[index % 4] + "\x1b[K").join("")
    + "\r\x1b[Kadded 1 package\r\nfound 0 vulnerabilities"
  const ui = await testRender(() => renderTool("TerminalRead", {
    action: "read", arguments: { terminalId: id, cursor: 0, limit: 32768 },
    result: { terminalId: id, cursor: ansiOutput.length, baseCursor: 0, ansiOutput },
    success: true,
  }), { width: 110, height: 45 })
  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("PS D:\\tools> npm install chalk")
    expect(frame).not.toContain("chalknpm install chalk")
    expect(frame).toContain("added 1 package")
    expect(frame).toContain("found 0 vulnerabilities")
  } finally {
    ui.renderer.destroy()
  }
})

