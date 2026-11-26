import { afterAll, beforeAll, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { terminal, terminalBatchCommands, terminalErrorJson } from "../../package/chat-ui-react/src/presentation/tools/terminal/render_terminal.js"
import { formatTerminalManagerText, terminalManager } from "../../package/chat-ui-react/src/presentation/tools/terminal/render_manager.js"
import type { TerminalRenderPayload } from "../../package/chat-ui-react/src/presentation/tool_renderer.types.js"
import { getLocale, setLocale } from "../../package/chat-ui-react/src/i18n/locale.public.js"

const previousLocale = getLocale()
beforeAll(() => setLocale("en"))
afterAll(() => setLocale(previousLocale))

const payload: TerminalRenderPayload = {
  action: "write", arguments: { terminalId: "term-a", commands: ["echo first", "echo second"] },
  result: { batch: true, commands: [
    { index: 0, command: "echo first", terminalId: "term-first", status: "running", pid: 431,
      logPath: "C:/logs/first.log", exitCode: null },
    { index: 1, command: "echo second", terminalId: "term-second", status: "running", pid: 432,
      logPath: "C:/logs/second.log", exitCode: 2 },
  ] },
  success: true,
  streams: [
    { index: 0, terminalId: "term-first", ansiBase64: btoa("first\n"), completed: false },
    { index: 1, terminalId: "term-second", ansiBase64: btoa("second\n"), completed: true },
  ],
}

test("historical TerminalWrite batch presents each unique terminal log, exit code and ANSI snapshot", () => {
  const commands = terminalBatchCommands(payload)
  expect(commands.map(command => command.terminalId)).toEqual(["term-first", "term-second"])
  expect(commands.map(command => command.status)).toEqual(["running", "completed"])
  expect(commands.map(command => command.stream?.ansiBase64)).toEqual([btoa("first\n"), btoa("second\n")])
  expect(commands.map(command => command.logPath)).toEqual(["C:/logs/first.log", "C:/logs/second.log"])
  expect(commands.map(command => command.pid)).toEqual([431, 432])
  expect(commands.map(command => command.exitCode)).toEqual([null, 2])
  const html = renderToStaticMarkup(terminal(payload))
  expect(html).toContain("2 commands · 1/2 done")
  expect(html).not.toContain("1 failed")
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
  expect(pending.every(command => command.terminalId === "")).toBe(true)
})

test("a failed-to-start command keeps its error and does not claim another command's stream", () => {
  const mixed: TerminalRenderPayload = {
    action: "write", success: false, arguments: { terminalId: "term-a", commands: ["missing", "echo ok"] },
    result: { batch: true, commands: [
      { index: 0, command: "missing", terminalId: "term-failed", status: "failed",
        error: { message: "Cannot start process" } },
      { index: 1, command: "echo ok", terminalId: "term-ok", status: "running" },
    ] },
    streams: [{ index: 1, terminalId: "term-ok",
      ansiBase64: btoa("ok\n"), completed: true }],
  }
  const rows = terminalBatchCommands(mixed)
  expect(rows.map(row => row.terminalId)).toEqual(["term-failed", "term-ok"])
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

test("TerminalRun renders an independent command bubble for each fresh terminal", () => {
  {
    const pending: TerminalRenderPayload = { action: "run",
      arguments: { commands: ["echo one", "echo two"] }, result: null, success: true }
    const pendingCommands = terminalBatchCommands(pending)
    expect(pendingCommands.map(row => row.command)).toEqual(["echo one", "echo two"])
    expect(pendingCommands.every(row => row.terminalId === "")).toBe(true)
    const pendingHtml = renderToStaticMarkup(terminal(pending))
    expect(pendingHtml).not.toContain("terminal-batch-tool")
    expect(pendingHtml.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
    expect(pendingHtml).toContain("echo one")
    expect(pendingHtml).toContain("echo two")

    const finished: TerminalRenderPayload = {
      ...pending,
      result: { batch: true, requested: 2,
        started: 2, failed: 0, running: 0, commands: [
          { index: 0, command: "echo one", terminalId: "term-one",
            status: "completed", exitCode: 0, logPath: "31.log" },
          { index: 1, command: "echo two", terminalId: "term-two",
            status: "completed", exitCode: 0, logPath: "32.log" },
        ] },
      streams: [
        { index: 0, terminalId: "term-one",
          ansiBase64: btoa("one"), completed: true },
        { index: 1, terminalId: "term-two",
          ansiBase64: btoa("two"), completed: true },
      ],
    }
    expect(terminalBatchCommands(finished).map(row => row.terminalId))
      .toEqual(["term-one", "term-two"])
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

test("production TerminalRun renders one row per distinct terminalId without commandId", () => {
  const data: TerminalRenderPayload = {
    action: "run", success: true, arguments: { commands: ["echo first", "echo second"] },
    result: { batch: true, commands: [
      { index: 0, command: "echo first", terminalId: "term-first",
        status: "completed", exitCode: 1, logPath: "db/terminal_logs/term-first/terminal.log" },
      { index: 1, command: "echo second", terminalId: "term-second",
        status: "completed", exitCode: 0, logPath: "db/terminal_logs/term-second/terminal.log" },
    ] },
    nativeCommands: [
      { terminalId: "term-first", status: "completed" },
      { terminalId: "term-second", status: "completed" },
    ],
    streams: [
      { index: 0, terminalId: "term-first", ansiBase64: btoa("first"), completed: true },
      { index: 1, terminalId: "term-second", ansiBase64: btoa("second"), completed: true },
    ],
  }
  const rows = terminalBatchCommands(data)
  expect(rows.map(row => row.terminalId)).toEqual(["term-first", "term-second"])
  expect(rows.map(row => row.terminalId)).toEqual(["term-first", "term-second"])
  expect(rows.map(row => row.stream?.ansiBase64)).toEqual([btoa("first"), btoa("second")])
  expect(rows.map(row => row.exitCode)).toEqual([1, 0])
  expect(renderToStaticMarkup(terminal(data)).match(/class="tool-row shell-tool terminal-run-tool"/g))
    .toHaveLength(2)
})

test("TerminalManager preserves status for each terminal even when Kill removed its DB log", () => {
  const data: TerminalRenderPayload = {
    action: "manager", arguments: {}, success: true, result: {
      terminalIds: ["term-first", "term-second"], commands: [
        { terminalId: "term-first", commandId: "000001", command: "echo first",
          status: "completed", logPath: "db/terminal_logs/term-first/000001.log" },
      ],
    },
    terminalStates: [
      { terminalId: "term-first", status: "completed", running: false,
        logPath: "db/terminal_logs/term-first/000001.log" },
      { terminalId: "term-second", status: "killed", running: false,
        logPath: "db/terminal_logs/term-second/000001.log" },
    ],
  }
  const html = renderToStaticMarkup(terminalManager(data))
  expect(html).toContain("term-first")
  expect(html).toContain("term-second")
  expect(formatTerminalManagerText([
    { terminalId: "term-second", commandId: "1", command: "", status: "killed",
      finishReason: null, logPath: "db/terminal_logs/term-second/000001.log" },
  ])).toContain("term-second")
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
  expect(html).toContain("Ran command for 0s")
  expect(html).toContain("Get-Location")
  expect(html).toContain("Get-ChildItem")
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain("failed")
  expect(html).not.toContain("permission_denied")
  expect(html).not.toContain("Terminal is not owned")
  expect(html).not.toContain("terminal-batch-tool")
})

test("TerminalInput presentation targets terminalId alone and never echoes submitted text", () => {
  const input: TerminalRenderPayload = {
    action: "input", arguments: { terminalId: "term-existing", text: "yes\n" },
    result: { action: "input", terminalId: "term-existing",
      status: "queued", queuedBytes: 4 },
    success: true,
  }
  const html = renderToStaticMarkup(terminal(input))
  expect(html).toContain("terminal-input-tool")
  expect(html).toContain("Terminal input")
  expect(html).toContain("term-existing")
  expect(html).not.toContain("#37")
  expect(html).not.toContain("yes\n")
  expect(html).not.toContain("terminal-batch-tool")
})

test("native command status cannot finish a batch before its own final PTY receipt", () => {
  const data: TerminalRenderPayload = {
    action: "run", success: true, arguments: { commands: ["not-a-program", "echo live"] },
    result: { batch: true, commands: [
      { index: 0, command: "not-a-program", status: "failed" },
      { index: 1, command: "echo live", terminalId: "term-live",
        status: "running", running: true, exitCode: null },
    ] },
    streams: [
      { index: 0, terminalId: "term-foreign", ansiBase64: btoa("unrelated"), completed: true },
      { index: 1, terminalId: "term-live", ansiBase64: btoa("partial"), completed: false },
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
