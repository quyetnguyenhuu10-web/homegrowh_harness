import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { terminal, terminalBatchCommands, terminalErrorJson } from "../src/presentation/tools/terminal/render_terminal.js"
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

test("TerminalRun renders an independent command bubble for new and existing terminals", () => {
  for (const terminalId of [undefined, "term-existing"]) {
    const args = { commands: ["echo one", "echo two"], ...(terminalId ? { terminalId } : {}) }
    const pending: TerminalRenderPayload = { action: "run", arguments: args, result: null, success: true }
    const pendingCommands = terminalBatchCommands(pending)
    expect(pendingCommands.map(row => row.command)).toEqual(["echo one", "echo two"])
    expect(pendingCommands.every(row => row.commandId === null)).toBe(true)
    const pendingHtml = renderToStaticMarkup(terminal(pending))
    expect(pendingHtml).not.toContain("terminal-batch-tool")
    expect(pendingHtml.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
    expect(pendingHtml).toContain("echo one")
    expect(pendingHtml).toContain("echo two")

    const finished: TerminalRenderPayload = {
      ...pending,
      result: { batch: true, terminalId: terminalId ?? "term-created", requested: 2,
        started: 2, failed: 0, running: 0, commands: [
          { index: 0, command: "echo one", terminalId: terminalId ?? "term-created",
            commandId: 31, status: "completed", exitCode: 0, logPath: "31.log" },
          { index: 1, command: "echo two", terminalId: terminalId ?? "term-created",
            commandId: 32, status: "completed", exitCode: 0, logPath: "32.log" },
        ] },
      streams: [
        { index: 0, terminalId: terminalId ?? "term-created", commandId: 31,
          ansiBase64: btoa("one"), completed: true },
        { index: 1, terminalId: terminalId ?? "term-created", commandId: 32,
          ansiBase64: btoa("two"), completed: true },
      ],
    }
    expect(terminalBatchCommands(finished).map(row => row.commandId)).toEqual([31, 32])
    expect(terminalBatchCommands(finished).map(row => row.stream?.ansiBase64)).toEqual([
      btoa("one"), btoa("two"),
    ])
    const finishedHtml = renderToStaticMarkup(terminal(finished))
    expect(finishedHtml.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
    expect(finishedHtml).not.toContain('data-command-id="31"')
    expect(finishedHtml).not.toContain('data-command-id="32"')
    expect(finishedHtml).not.toContain('Log: 31.log')
    expect(finishedHtml).not.toContain('Log: 32.log')
    expect(finishedHtml).not.toContain("terminal-batch-tool")
  }
})

test("TerminalRun keeps modelText and native log metadata out of normal command bubbles", () => {
  const data: TerminalRenderPayload = {
    action: "run", success: true, arguments: { commands: ["echo clean"] },
    result: { batch: true, terminalId: "term-private", commands: [{
      index: 0, terminalId: "term-private", commandId: 51, command: "echo clean",
      status: "completed", pid: 900, exitCode: 0, logPath: "C:/private/51.log",
      modelText: "terminalId: term-private\ncommandId: 51\nlogPath: C:/private/51.log",
    }] },
  }
  const [command] = terminalBatchCommands(data)
  expect(command.output).toBe("")
  const html = renderToStaticMarkup(terminal(data))
  expect(html).toContain("echo clean")
  expect(html).not.toContain("terminalId:")
  expect(html).not.toContain("commandId:")
  expect(html).not.toContain("logPath:")
  expect(html).not.toContain("C:/private/51.log")
  expect(html).not.toContain("PID 900")
  expect(html).not.toContain("term-private")
})

test("rejected TerminalRun keeps a neutral bubble for each command with original JSON available", () => {
  const error = {
    source: "sessions_v2", operation: "terminal_run", type: "permission_denied",
    message: "Terminal is not owned by this conversation",
    data: [{ terminalId: "term-expired" }], causes: [],
  }
  const rejected: TerminalRenderPayload = {
    action: "run",
    arguments: { commands: ["Get-Location", "Get-ChildItem"], terminalId: "term-expired" },
    result: null, success: false, failureMessage: error.message, error, seconds: 0,
    status: "completed",
  }
  expect(terminalErrorJson(rejected)).toBe(JSON.stringify(error, null, 2))
  const html = renderToStaticMarkup(terminal(rejected))
  expect(html.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
  expect(html).toContain("Ran for 0s")
  expect(html).toContain("Get-Location")
  expect(html).toContain("Get-ChildItem")
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain("failed")
  expect(html).not.toContain("permission_denied")
  expect(html).not.toContain("Terminal is not owned")
  expect(html).not.toContain("terminal-batch-tool")
})

test("TerminalInput presentation shows the targeted command and submitted text, not result echo", () => {
  const input: TerminalRenderPayload = {
    action: "input", arguments: { terminalId: "term-existing", commandId: 37, text: "yes\n" },
    result: { action: "input", terminalId: "term-existing", commandId: 37,
      status: "queued", queuedBytes: 4 },
    success: true,
  }
  const html = renderToStaticMarkup(terminal(input))
  expect(html).toContain("terminal-input-tool")
  expect(html).toContain("Input terminal")
  expect(html).toContain("term-existing · #37")
  expect(html).not.toContain("yes\n")
  expect(html).not.toContain("terminal-batch-tool")
})

test("native command status cannot finish a batch before its own final PTY receipt", () => {
  const data: TerminalRenderPayload = {
    action: "run", success: true, arguments: { commands: ["not-a-program", "echo live"] },
    result: { batch: true, terminalId: "term-a", commands: [
      { index: 0, command: "not-a-program", terminalId: "term-a", status: "failed" },
      { index: 1, command: "echo live", terminalId: "term-a", commandId: 17,
        status: "completed", running: false, exitCode: 0 },
    ] },
    streams: [
      { index: 0, terminalId: "term-a", commandId: 123, ansiBase64: btoa("unrelated"), completed: true },
      { index: 1, terminalId: "term-a", commandId: 17, ansiBase64: btoa("partial"), completed: false },
    ],
  }
  const rows = terminalBatchCommands(data)
  expect(rows[0]?.stream).toBeUndefined()
  expect(rows[0]?.done).toBe(true)
  expect(rows[1]?.stream?.ansiBase64).toBe(btoa("partial"))
  expect(rows[1]?.done).toBe(false)
  const html = renderToStaticMarkup(terminal(data))
  expect(html.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
  expect(html).not.toContain('data-command-id="17"')
  expect(html).not.toContain("terminal-batch-tool")
})
