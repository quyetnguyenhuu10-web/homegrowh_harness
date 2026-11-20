import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createDisplayProjectionOwner } from "../../../backend/src/backend/display_projection.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/desktop-event-dispatcher"
import { error, object, isRenderItem } from "@hh/desktop-protocol"

const { createDisplayProjection } = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})

const document = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const commands = [
  { index: 0, command: "echo first", terminalId: "term-test", commandId: 3, status: "running", logPath: "3.log" },
  { index: 1, command: "echo second", terminalId: "term-test", commandId: 4, status: "running", logPath: "4.log" },
]
const ref = [{ type: "desktop_run_id", value: "run" }]
const snapshot = { source: "sessions_v2", type: "tool_snapshot", row_position: 1, timestamp_ms: 100,
  references: ref, data: { turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "call", type: "function", function: { name: "TerminalWrite",
      arguments: JSON.stringify({ terminalId: "term-test", commands: ["echo first", "echo second"] }) } } } }
const result = { source: "sessions_v2", type: "tool_result", row_position: 2, timestamp_ms: 200,
  references: ref, data: { call_id: "call", result: { role: "tool", tool_call_id: "call",
    content: JSON.stringify({ results: [{ ok: true, value: {
      batch: true, terminalId: "term-test", commands,
    }, error: null }] }) } } }

test("historical display projection loads every batch ANSI stream and routes secondary command receipts", async () => {
  const completed = new Set<number>()
  const access = {
    tool: async () => null, row: async () => null,
    terminal: async (_terminalId: string, commandId: number) => ({
      ansiBase64: btoa(`output-${commandId}`), completed: completed.has(commandId),
    }),
  }
  const projection = createDisplayProjection("conversation", document, access)
  await projection.event(snapshot)
  await projection.event(result)
  let [entry] = projection.changes().rows
  expect(entry.row.type).toBe("tool")
  if (entry.row.type !== "tool") return
  expect(entry.row.lifecycle?.status).toBe("running")
  expect(entry.row.payload.streams?.map(stream => stream.commandId)).toEqual([3, 4])
  expect(entry.row.payload.streams?.map(stream => stream.ansiBase64)).toEqual([btoa("output-3"), btoa("output-4")])
  completed.add(4)
  await projection.terminal({ terminal_id: "term-test", command_id: 4, revision: "rev-4" })
  ;[entry] = projection.changes().rows
  if (entry.row.type !== "tool") return
  expect(entry.row.lifecycle?.status).toBe("running")
  expect(entry.row.payload.streams?.map(stream => stream.completed)).toEqual([false, true])
  completed.add(3)
  await projection.terminal({ terminal_id: "term-test", command_id: 3, revision: "rev-3" })
  ;[entry] = projection.changes().rows
  if (entry.row.type !== "tool") return
  expect(entry.row.lifecycle?.status).toBe("completed")
  expect(entry.row.payload.streams?.map(stream => stream.completed)).toEqual([true, true])
  const rehydrated = createDisplayProjection("conversation", document, access)
  await rehydrated.event(snapshot)
  await rehydrated.event(result)
  const [restored] = rehydrated.changes().rows
  expect(restored.row.type === "tool" && restored.row.lifecycle?.status).toBe("completed")
  expect(restored.id).toBe(entry.id)

  // A new incremental reducer sees only a PTY revision, without replaying
  // old tool events. It must accept the persistent tool lookup by secondary ID.
  const persisted = projection.changes().tools[0]
  const incremental = createDisplayProjection("conversation", document, {
    ...access,
    tool: async identity => identity.command_id === 4 ? persisted : null,
    row: async id => id === entry.id ? entry.row : null,
  })
  await incremental.terminal({ terminal_id: "term-test", command_id: 4, revision: "rev-5" })
  const delta = incremental.changes()
  expect(delta.rows).toHaveLength(1)
  expect(delta.rows[0]?.id).toBe(entry.id)
  expect(delta.rows[0]?.row.type === "tool" && delta.rows[0]?.row.lifecycle?.status).toBe("completed")
})

test("historical batch projects start failures without inventing command identities or ANSI buffers", async () => {
  const tried: number[] = []
  const projection = createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async (_terminalId, commandId) => {
      tried.push(commandId)
      return { ansiBase64: btoa("hello"), completed: true }
    },
  })
  await projection.event(snapshot)
  const failedCommands = [
    { index: 0, command: "not-found", status: "failed", terminalId: "term-test",
      error: { source: "native", message: "Cannot start process" } },
    { index: 1, command: "echo second", status: "completed", terminalId: "term-test", commandId: 4 },
  ]
  const mixedResult = structuredClone(result)
  mixedResult.data.result.content = JSON.stringify({ results: [{ ok: true, error: null,
    value: { batch: true, terminalId: "term-test", commands: failedCommands } }] })
  await projection.event(mixedResult)
  const [row] = projection.changes().rows
  expect(tried).toEqual([4])
  expect(row.row.type).toBe("tool")
  if (row.row.type !== "tool") return
  expect(row.row.lifecycle?.status).toBe("completed")
  expect(row.row.payload.streams?.map(stream => stream.index)).toEqual([1])
  expect(row.row.payload.result?.commands?.[0]?.status).toBe("failed")

  const allFailed = createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => { throw Error("No PTY history exists for failed-to-start command") },
  })
  await allFailed.event(snapshot)
  const failureResult = structuredClone(mixedResult)
  failureResult.data.result.content = JSON.stringify({ results: [{ ok: true, error: null,
    value: { batch: true, terminalId: "term-test", commands: failedCommands.slice(0, 1) } }] })
  await allFailed.event(failureResult)
  const [onlyFailed] = allFailed.changes().rows
  expect(onlyFailed.row.type === "tool" && onlyFailed.row.lifecycle?.status).toBe("completed")
  if (onlyFailed.row.type === "tool") expect(onlyFailed.row.payload.streams).toEqual([])
})

test("exit code 2 is still a completed TerminalRun in historical projection", async () => {
  const projection = createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => ({ ansiBase64: btoa("pytest collection error"), completed: true }),
  })
  const invoked = structuredClone(snapshot)
  invoked.data.tool_call.function.name = "TerminalRun"
  invoked.data.tool_call.function.arguments = JSON.stringify({
    commands: ["python -m pytest tests/model/test_kda_cycle.py"],
  })
  const returned = structuredClone(result)
  returned.data.result.content = JSON.stringify({ results: [{
    ok: true, error: null, value: { batch: true, action: "run", terminalId: "term-test",
      commands: [{
        index: 0, terminalId: "term-test", commandId: 3,
        command: "python -m pytest tests/model/test_kda_cycle.py",
        status: "exited", running: false, exitCode: 2, error: null,
        stdout: "collected 0 items / 1 error",
      }] },
  }] })
  await projection.event(invoked)
  await projection.event(returned)
  const [entry] = projection.changes().rows
  expect(entry.row.type).toBe("tool")
  if (entry.row.type !== "tool") return
  expect(entry.row.lifecycle?.status).toBe("completed")
  expect(entry.row.payload).toMatchObject({
    success: true, result: { commands: [{ status: "completed", exitCode: 2, error: null }] },
  })
  expect(entry.row.payload.streams?.[0]?.completed).toBe(true)
})

test("TerminalRun rejection preserves the original native error without creating terminal streams", async () => {
  const originalError = {
    source: "sessions_v2", operation: "terminal_run", type: "permission_denied",
    message: "Terminal is not owned by this conversation",
    data: [{ terminalId: "term-expired" }], causes: [],
  }
  const rejectedSnapshot = structuredClone(snapshot)
  rejectedSnapshot.data.tool_call.function.name = "TerminalRun"
  rejectedSnapshot.data.tool_call.function.arguments = JSON.stringify({
    terminalId: "term-expired", commands: ["Get-Location", "Get-ChildItem"],
  })
  const rejectedResult = structuredClone(result)
  rejectedResult.data.result.content = JSON.stringify({
    results: [{ ok: false, value: null, error: originalError }],
  })
  const projection = createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => { throw Error("Rejected TerminalRun cannot own a native stream") },
  })
  await projection.event(rejectedSnapshot)
  await projection.event(rejectedResult)
  const [entry] = projection.changes().rows
  expect(entry.row.type).toBe("tool")
  if (entry.row.type !== "tool") return
  expect(entry.row.lifecycle?.status).toBe("completed")
  expect(entry.row.payload.result).toBeNull()
  expect(entry.row.payload.error).toEqual(originalError)
  expect(entry.row.payload.failureMessage).toBe(originalError.message)
  expect(entry.row.payload.streams).toBeUndefined()
})

test("TerminalRun batches restore independent command histories for both created and reused terminals", async () => {
  for (const requestedTerminalId of [undefined, "term-existing"]) {
    const termId = requestedTerminalId ?? "term-created"
    const invoked = structuredClone(snapshot)
    invoked.data.tool_call.function.name = "TerminalRun"
    invoked.data.tool_call.function.arguments = JSON.stringify({
      commands: ["echo first", "echo second"],
      ...(requestedTerminalId ? { terminalId: requestedTerminalId } : {}),
    })
    const returned = structuredClone(result)
    returned.data.result.content = JSON.stringify({ results: [{ ok: true, error: null,
      value: { batch: true, action: "run", terminalId: termId, commands: commands.map((entry) => ({
        ...entry, terminalId: termId,
      })) } }] })
    const completed = new Set<number>()
    const projection = createDisplayProjection("conversation", document, {
      tool: async () => null, row: async () => null,
      terminal: async (terminalId, commandId) => {
        expect(terminalId).toBe(termId)
        return { ansiBase64: btoa(`log-${commandId}`), completed: completed.has(commandId) }
      },
    })
    await projection.event(invoked)
    await projection.event(returned)
    let [entry] = projection.changes().rows
    expect(entry.row.type).toBe("tool")
    if (entry.row.type !== "tool") continue
    expect(entry.row.name).toBe("TerminalRun")
    expect(entry.row.payload.streams?.map(stream => stream.commandId)).toEqual([3, 4])
    expect(entry.row.lifecycle?.status).toBe("running")
    completed.add(3)
    completed.add(4)
    await projection.terminal({ terminal_id: termId, command_id: 4, revision: "done-second" })
    ;[entry] = projection.changes().rows
    expect(entry.row.type === "tool" && entry.row.lifecycle?.status).toBe("completed")
  }
})

test("production TerminalRun restores two distinct terminal IDs with commandId=1", async () => {
  const invoked = structuredClone(snapshot)
  invoked.data.tool_call.function.name = "TerminalRun"
  invoked.data.tool_call.function.arguments = JSON.stringify({ commands: ["echo first", "echo second"] })
  const native = [
    { index: 0, command: "echo first", terminalId: "term-first", commandId: 1, status: "running",
      logPath: "db/terminal_logs/term-first/000001.log" },
    { index: 1, command: "echo second", terminalId: "term-second", commandId: 1, status: "running",
      logPath: "db/terminal_logs/term-second/000001.log" },
  ]
  const returned = structuredClone(result)
  returned.data.result.content = JSON.stringify({ results: [{ ok: true, error: null,
    value: { batch: true, action: "run", commands: native } }] })
  const completed = new Set(["term-first"])
  const projection = createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async (terminalId, commandId) => {
      expect(commandId).toBe(1)
      return { ansiBase64: btoa(terminalId), completed: completed.has(terminalId) }
    },
  })
  await projection.event(invoked)
  await projection.event(returned)
  let [entry] = projection.changes().rows
  if (entry.row.type !== "tool") throw Error("Tool row missing")
  expect(entry.row.payload.nativeCommands?.map(command => command.terminalId))
    .toEqual(["term-first", "term-second"])
  expect(entry.row.payload.streams?.map(stream => stream.completed)).toEqual([true, false])
  expect(entry.row.lifecycle?.status).toBe("running")
  completed.add("term-second")
  await projection.terminal({ terminal_id: "term-second", command_id: 1, revision: "done-second" })
  ;[entry] = projection.changes().rows
  expect(entry.row.type === "tool" && entry.row.lifecycle?.status).toBe("completed")
  if (entry.row.type === "tool")
    expect(entry.row.payload.streams?.map(stream => stream.ansiBase64))
      .toEqual([btoa("term-first"), btoa("term-second")])
})

test("TerminalInput projects an ordinary receipt without subscribing to native output", async () => {
  const invoked = structuredClone(snapshot)
  invoked.data.tool_call.function.name = "TerminalInput"
  invoked.data.tool_call.function.arguments = JSON.stringify({
    terminalId: "term-existing", text: "continue\n",
  })
  const returned = structuredClone(result)
  returned.data.result.content = JSON.stringify({ results: [{ ok: true, error: null,
    value: { action: "input", terminalId: "term-existing",
      status: "queued", queuedBytes: 9 } }] })
  const projection = createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => { throw Error("TerminalInput must not read a PTY history") },
  })
  await projection.event(invoked)
  await projection.event(returned)
  const [entry] = projection.changes().rows
  expect(entry.row.type).toBe("tool")
  if (entry.row.type !== "tool") return
  expect(entry.row.name).toBe("TerminalInput")
  expect(entry.row.lifecycle?.status).toBe("completed")
  expect(entry.row.payload.action).toBe("input")
  expect(entry.row.payload.result?.queuedBytes).toBe(9)
})
