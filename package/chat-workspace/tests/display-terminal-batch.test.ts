import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createDisplayProjection } from "../src/backend/display_projection.js"

const document = JSON.parse(await readFile(new URL("../lib/tool_status/tool_status.json", import.meta.url), "utf8"))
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

test("TerminalInput projects an ordinary receipt without subscribing to native output", async () => {
  const inputDocument = structuredClone(document)
  inputDocument.tools.TerminalInput = {
    renderer: "TerminalInput", lifecycle: "ordinary", extends: "terminal",
    fields: { action: { literal: "input" } },
  }
  const invoked = structuredClone(snapshot)
  invoked.data.tool_call.function.name = "TerminalInput"
  invoked.data.tool_call.function.arguments = JSON.stringify({
    terminalId: "term-existing", commandId: 9, text: "continue\n",
  })
  const returned = structuredClone(result)
  returned.data.result.content = JSON.stringify({ results: [{ ok: true, error: null,
    value: { action: "input", terminalId: "term-existing", commandId: 9,
      status: "queued", queuedBytes: 9 } }] })
  const projection = createDisplayProjection("conversation", inputDocument, {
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
