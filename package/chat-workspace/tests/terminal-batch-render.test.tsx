import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { terminal, terminalBatchCommands } from "../src/presentation/tools/terminal/render_terminal.js"
import type { TerminalRenderPayload } from "../src/presentation/tool_renderer.types.js"

const payload: TerminalRenderPayload = {
  action: "write", arguments: { terminalId: "term-a", commands: ["echo first", "echo second"] },
  result: { batch: true, terminalId: "term-a", commands: [
    { index: 0, commandId: 7, command: "echo first", terminalId: "term-a", status: "running", pid: 431,
      logPath: "C:/logs/first.log", exitCode: null },
    { index: 1, commandId: 8, command: "echo second", terminalId: "term-a", status: "running", pid: 432,
      logPath: "C:/logs/second.log", exitCode: 2 },
  ] },
  success: true,
  streams: [
    { index: 0, terminalId: "term-a", commandId: 7, ansiBase64: btoa("first\n"), completed: false },
    { index: 1, terminalId: "term-a", commandId: 8, ansiBase64: btoa("second\n"), completed: true },
  ],
}

test("TerminalWrite batch preserves distinct command IDs, log paths, exit codes and ANSI snapshots", () => {
  const commands = terminalBatchCommands(payload)
  expect(commands.map(command => command.commandId)).toEqual([7, 8])
  expect(commands.map(command => command.status)).toEqual(["running", "failed"])
  expect(commands.map(command => command.stream?.ansiBase64)).toEqual([btoa("first\n"), btoa("second\n")])
  expect(commands.map(command => command.logPath)).toEqual(["C:/logs/first.log", "C:/logs/second.log"])
  expect(commands.map(command => command.pid)).toEqual([431, 432])
  expect(commands.map(command => command.exitCode)).toEqual([null, 2])
  const html = renderToStaticMarkup(terminal(payload))
  expect(html).toContain("2 commands · 1/2 done · 1 failed")
  expect(html.match(/terminal-batch-tool/g)?.length).toBe(1)
})

test("legacy TerminalWrite remains a single-command presentation and batch pending rows show submitted commands", () => {
  const legacy = renderToStaticMarkup(terminal({ action: "write", arguments: { command: "whoami" },
    result: { commandId: 42, terminalId: "term-a", output: "user" }, success: true }))
  expect(legacy).toContain("whoami")
  expect(legacy).not.toContain("terminal-batch-tool")
  const pending = terminalBatchCommands({ action: "write", arguments: { commands: ["first", "second"] },
    result: null, success: true })
  expect(pending.map(command => command.command)).toEqual(["first", "second"])
  expect(pending.every(command => command.commandId === null)).toBe(true)
})

test("a failed-to-start command keeps its error and does not claim another command's stream", () => {
  const mixed: TerminalRenderPayload = {
    action: "write", success: false, arguments: { terminalId: "term-a", commands: ["missing", "echo ok"] },
    result: { batch: true, commands: [
      { index: 0, command: "missing", terminalId: "term-a", status: "failed",
        error: { message: "Cannot start process" } },
      { index: 1, command: "echo ok", terminalId: "term-a", commandId: 13, status: "running" },
    ] },
    streams: [{ index: 1, terminalId: "term-a", commandId: 13,
      ansiBase64: btoa("ok\n"), completed: true }],
  }
  const rows = terminalBatchCommands(mixed)
  expect(rows.map(row => row.commandId)).toEqual([null, 13])
  expect(rows.map(row => row.status)).toEqual(["failed", "completed"])
  expect(rows.map(row => row.done)).toEqual([true, true])
  expect(rows[0]?.stream).toBeUndefined()
  expect(rows[0]?.output).toBe("Cannot start process")
  expect(rows[1]?.stream?.ansiBase64).toBe(btoa("ok\n"))
  expect(renderToStaticMarkup(terminal(mixed))).toContain("2 commands · 2/2 done · 1 failed")
})

test("pipe stdout and stderr remain visible without native ANSI bytes, and killed commands stay failures", () => {
  const data: TerminalRenderPayload = { action: "write", success: true,
    arguments: { terminalId: "term-pipe", commands: ["diagnose"] },
    result: { batch: true, commands: [{ commandId: 25, command: "diagnose", terminalId: "term-pipe",
      status: "killed", exitCode: 137, running: false, stdout: "stdout line", stderr: "stderr line" }] },
    streams: [{ index: 0, terminalId: "term-pipe", commandId: 25, ansiBase64: "", completed: true }],
  }
  const [command] = terminalBatchCommands(data)
  expect(command.status).toBe("killed")
  expect(command.done).toBe(true)
  expect(command.output).toBe("stdout line\nstderr line")
  expect(renderToStaticMarkup(terminal(data))).toContain("1 commands · 1/1 done · 1 failed")
})
