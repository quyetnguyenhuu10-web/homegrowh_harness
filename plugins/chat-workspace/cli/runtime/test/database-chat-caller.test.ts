import { expect, test } from "bun:test"

import {
  createChatRenderBuffer,
  type ChatRenderBufferChange,
  type ChatRenderItem,
} from "../../tui/src/index.js"
import type { DatabaseApi } from "../src/lib/database-api.contract.js"
import { createDatabaseChatCaller, renderItemFromDatabaseEvent } from "../src/package/host_chat.public.js"
import type { RuntimeEvent } from "../src/runtime.js"

function userEvent(row: number): RuntimeEvent {
  return {
    row_position: BigInt(row),
    kind: "event",
    sequence: BigInt(row),
    timestamp_ms: BigInt(row),
    source: "host_cli",
    level: 2,
    type: "user_message",
    references: [],
    data: {
      content: `user-${row}`,
      provider: "openai",
      model_id: "fixture",
    },
  }
}

test("DB render projection preserves Send input ID and supports older events without it", () => {
  const existing = userEvent(42)
  expect(renderItemFromDatabaseEvent(existing)).toEqual({
    id: "db-row-42", type: "user", content: "user-42",
  })
  const correlated = {
    ...existing,
    data: { content: "user-42", input_id: "chat-input-abc-7", provider: "openai", model_id: "fixture" },
  }
  expect(renderItemFromDatabaseEvent(correlated)).toEqual({
    id: "db-row-42", type: "user", content: "user-42", inputId: "chat-input-abc-7",
  })
})

test("Computer Use V2 native tool rows restore through DB pagination into the TUI buffer", async () => {
  const names = ["ComputerScanWindows", "ComputerGetWindow", "ComputerScreenshotWindow",
    "ComputerMovePoint", "ComputerLeftClickElement", "ComputerListElements"] as const
  const argumentsByName = {
    ComputerScanWindows: {},
    ComputerGetWindow: { window: "12345" },
    ComputerScreenshotWindow: { window: "12345" },
    ComputerMovePoint: { window: "12345", point: { x: 280, y: 130 } },
    ComputerLeftClickElement: { window: "12345", element: { name: "Composer", path: [0, 1] } },
    ComputerListElements: { window: "12345" },
  }
  const valuesByName = {
    ComputerScanWindows: [{ window: "12345", title: "Editor", process_id: 48, foreground: true, visible: true }],
    ComputerGetWindow: { window: "12345", title: "Editor", process_id: 48, class_name: "EditorApp",
      x: 30, y: 50, width: 600, height: 400, foreground: true, minimized: false, maximized: false,
      elements: [{ index: 0, reference: { name: "Composer", control_type: 50004 }, enabled: true, offscreen: false }],
      truncated: false },
    ComputerScreenshotWindow: { mime: "image/png", width: 600, height: 400 },
    ComputerMovePoint: true,
    ComputerLeftClickElement: true,
    ComputerListElements: { elements: [{
      index: 0, reference: { name: "Composer", control_type: 50004 },
      enabled: true, offscreen: false }], truncated: false },
  }
  const events: RuntimeEvent[] = []
  names.forEach((name, index) => {
    const id = `computer-use-${index}`
    const args = argumentsByName[name]
    const tool = { id, type: "function", function: { name, arguments: JSON.stringify(args) } }
    const native = { version: 1, tool: name, call_id: id,
      results: [{ ok: true, value: valuesByName[name], error: null }] }
    const outer = { version: 1, tool, call_id: id,
      results: [{ ok: true, value: native, error: null }] }
    events.push({ ...userEvent(index * 2 + 1), source: "sessions_v2", type: "tool_snapshot",
      data: { call_id: id, tool_call: tool, ready: true } })
    events.push({ ...userEvent(index * 2 + 2), source: "sessions_v2", type: "tool_result",
      data: { call_id: id, result: { role: "tool", tool_call_id: id,
        content: name === "ComputerScreenshotWindow" ? [
          { type: "input_text", text: JSON.stringify(native) },
          { type: "input_image", image_url: "data:image/png;base64,DO_NOT_RENDER" },
        ] : JSON.stringify(outer) } } })
  })

  const buffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, buffer,
    { pageSize: 6, maxPages: 2, databaseReadLimit: 1 })
  await caller.restoreLatest()
  const restored = buffer.snapshot()
  expect(restored).toHaveLength(6)
  expect(restored.map((item) => item.type === "tool" ? item.name : null)).toEqual([...names])
  expect(restored[1]).toMatchObject({ type: "tool", name: "ComputerGetWindow", payload: {
    info: { title: "Editor" }, elements: [{ name: "Composer" }], success: true,
  } })
  expect(restored[2]).toMatchObject({ type: "tool", name: "ComputerScreenshotWindow", payload: {
    image: { mime: "image/png", width: 600, height: 400 }, success: true,
  } })
  expect(restored[3]).toMatchObject({ type: "tool", name: "ComputerMovePoint", payload: {
    target: "(280, 130)", action: "Move only", success: true,
  } })
  expect(restored[4]).toMatchObject({ type: "tool", name: "ComputerLeftClickElement", payload: {
    target: "Composer · 0/1", action: "Left click", success: true,
  } })
  expect(restored[5]).toMatchObject({ type: "tool", name: "ComputerListElements", payload: {
    window: "12345", elements: [{ name: "Composer" }], success: true,
  } })
  expect(JSON.stringify(restored)).not.toContain("DO_NOT_RENDER")
})

test("Terminal action results restore distinct snapshots across database pages", async () => {
  const actions = [
    ["run", { shell: "auto", argv: ["-NoLogo"], command: "npm run dev" }, { terminalId: "t-0123456789abcdef_p42", pid: 42, status: "starting" }],
    ["write", { terminalId: "t-0123456789abcdef_p42", command: "echo ready", stopBefore: true }, { bytes: 10 }],
    ["manager", { terminalId: "t-0123456789abcdef_p42" }, { commands: [{ commandId: "000001", command: "npm run dev", status: "running", finishReason: null }] }],
    ["status", { terminalId: "t-0123456789abcdef_p42" }, { running: true, pid: 42, exitCode: null }],
    ["kill", { terminalId: "t-0123456789abcdef_p42" }, { killed: true }],
  ] as const
  const events: RuntimeEvent[] = []
  for (const [index, [action, args, value]] of actions.entries()) {
    const callId = `terminal-call-${index}`
    const name = `Terminal${action[0]!.toUpperCase()}${action.slice(1)}`
    events.push({ ...userEvent(index * 2 + 1), source: "sessions_v2", type: "tool_snapshot",
      data: { tool_call: { id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }, ready: true } })
    events.push({ ...userEvent(index * 2 + 2), source: "sessions_v2", type: "tool_result",
      data: { call_id: callId, result: { role: "tool", tool_call_id: callId,
        content: JSON.stringify({ results: [{ ok: true, value, error: null }] }) } } })
  }
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, renderBuffer,
    { pageSize: 7, maxPages: 2, databaseReadLimit: 1 })
  await caller.restoreLatest()
  const restored = renderBuffer.snapshot()
  expect(restored).toHaveLength(actions.length)
  for (const [index, [action, args, value]] of actions.entries()) {
    const name = `Terminal${action[0]!.toUpperCase()}${action.slice(1)}`
    expect(restored[index]).toMatchObject({ type: "tool", name,
      payload: { action, arguments: args, result: value, success: true } })
  }
})

test("TerminalRun and TerminalWrite restore command-specific ANSI snapshots from DB", async () => {
  const terminalId = "term-persisted"
  const ansi = Buffer.from("\x1b[31mFail\r\x1b[32mPass\x1b[0m\n")
  const events: RuntimeEvent[] = []
  for (const [index, name] of ["TerminalRun", "TerminalWrite"].entries()) {
    const callId = `call-command-${index + 1}`
    events.push({ ...userEvent(index * 2 + 1), source: "sessions_v2", type: "tool_snapshot",
      data: { tool_call: { id: callId, type: "function", function: {
        name, arguments: JSON.stringify({ command: `command-${index + 1}` }),
      } }, ready: true } })
    events.push({ ...userEvent(index * 2 + 2), source: "sessions_v2", type: "tool_result",
      data: { call_id: callId, result: { role: "tool", tool_call_id: callId,
        content: JSON.stringify({ results: [{ ok: true, value: {
          terminalId, commandId: index + 1, status: "running",
        }, error: null }] }) } } })
  }
  const reads: string[] = []
  const database: DatabaseApi = {
    ...fakeDatabase(events),
    async readTerminalStream(_directory, _file, id, commandId) {
      reads.push(`${id}:${commandId}`)
      return commandId === 1
        ? { ansiBase64: ansi.toString("base64"), completed: true }
        : { ansiBase64: Buffer.from("Second command").toString("base64"), completed: false }
    },
  }
  const buffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(database, { directory: "repo", file: "conversation.db" }, buffer,
    { pageSize: 3, databaseReadLimit: 1 })
  await caller.restoreLatest()
  const restored = buffer.snapshot()
  expect(restored).toHaveLength(2)
  expect(restored[0]).toMatchObject({ type: "tool", name: "TerminalRun", payload: {
    stream: { ansiBase64: ansi.toString("base64"), completed: true },
  } })
  expect(restored[1]).toMatchObject({ type: "tool", name: "TerminalWrite", payload: {
    stream: { ansiBase64: Buffer.from("Second command").toString("base64"), completed: false },
  } })
  expect(reads).toEqual([`${terminalId}:1`, `${terminalId}:2`])
  await caller.restoreLatest()
  expect(buffer.snapshot()).toHaveLength(2)
  expect(buffer.snapshot()[0]?.id).toBe(restored[0]?.id)
  expect(buffer.snapshot()[1]?.id).toBe(restored[1]?.id)
  // The two rows are already held by the render buffer: no DB stream reads
  // when the latest-page diff runs again.
  expect(reads).toEqual([`${terminalId}:1`, `${terminalId}:2`])
})

test("Terminal failure remains renderable with its original action", async () => {
  const call = { id: "terminal-failure", type: "function", function: { name: "Terminal", arguments: JSON.stringify({ action: "run", shell: "bash", command: "echo ready" }) } }
  const events: RuntimeEvent[] = [
    { ...userEvent(1), source: "sessions_v2", type: "tool_snapshot", data: { ready: true, tool_call: call } },
    { ...userEvent(2), source: "sessions_v2", type: "tool_result", data: { call_id: call.id,
      result: { role: "tool", tool_call_id: call.id, content: JSON.stringify({ results: [{ ok: false,
        value: null, error: { message: "Shell executable not found" } }] }) } } },
  ]
  const renderBuffer = createChatRenderBuffer()
  await createDatabaseChatCaller(fakeDatabase(events), { directory: "fixture", file: "conversation.db" }, renderBuffer).restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([{ type: "tool", name: "Terminal",
    payload: { action: "run", success: false, failureMessage: "Shell executable not found" } }])
})

test("whitespace-only content snapshots do not create blank rows before tools", async () => {
  const emptyContent = {
    ...userEvent(5),
    source: "provider",
    type: "content_snapshot",
    data: { phase: "request", content: "\n" },
  }
  const toolSnapshot = {
    ...userEvent(3),
    source: "sessions_v2",
    type: "tool_snapshot",
    data: {
      ready: true,
      tool_call: {
        id: "call-glob-1",
        type: "function",
        function: { name: "glob", arguments: JSON.stringify({ pattern: "*.ts" }) },
      },
    },
  }
  const toolResult = {
    ...userEvent(6),
    source: "sessions_v2",
    type: "tool_result",
    data: {
      call_id: "call-glob-1",
      result: {
        role: "tool",
        tool_call_id: "call-glob-1",
        content: JSON.stringify({
          version: 1,
          call_id: "call-glob-1",
          results: [{ ok: true, value: { output: "main.ts", metadata: { count: 1, truncated: false } }, error: null }],
        }),
      },
    },
  }

  expect(renderItemFromDatabaseEvent(emptyContent)).toBeNull()
  expect(renderItemFromDatabaseEvent({ ...emptyContent, data: { phase: "request", content: " \n\n\t" } })).toBeNull()
  expect(renderItemFromDatabaseEvent({ ...emptyContent, data: { phase: "request", content: "\n\nHello" } })).toMatchObject({ type: "reply", content: "\n\nHello" })

  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase([userEvent(1), toolSnapshot, emptyContent, toolResult]),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
  )
  await caller.restoreLatest()
  expect(renderBuffer.snapshot().map((item) => item.type)).toEqual(["user", "tool"])
  expect(rows(renderBuffer.snapshot())).toEqual([1, 6])
})

function fakeDatabase(events: RuntimeEvent[]): DatabaseApi {
  return {
    appendEvent: async () => ({ row_position: 1n }),
    appendUser: async () => ({ row_position: 1n }),
    readMessageBody: async () => null,
    materializeNormalizedHistory: async () => ({ row_position: 1n, message_count: 0 }),
    readNormalizedHistory: async () => null,
    readProtocolHistory: async () => ({ input: [] }),
    getSessionCurrent: async () => null,
    page: async (_directory, _file, before, limit = 120, after) => {
      if (after !== undefined) {
        const candidates = events.filter((event) => BigInt(event.row_position!) > after)
        return {
          events: candidates.slice(0, limit),
          has_older: true,
          has_newer: candidates.length > limit,
        }
      }

      const candidates = before === undefined
        ? events
        : events.filter((event) => BigInt(event.row_position!) < before)
      const selected = candidates.slice(-limit)
      return {
        events: selected,
        has_older: candidates.length > selected.length,
        has_newer: before !== undefined,
      }
    },
  }
}

function rows(items: readonly ChatRenderItem[]): number[] {
  return items.map((item) => Number(item.id!.slice("db-row-".length)))
}

test("Cancel restores one correlated row across raw DB pages and reused command ids", async () => {
  const cancel = (row: number, type: string, error?: unknown): RuntimeEvent => ({
    kind: "event", row_position: BigInt(row), sequence: row, timestamp_ms: row,
    source: "sessions_v2", type, level: error === undefined ? 2 : 4,
    references: [{ type: "command_id", value: "7" }],
    data: { command_id: 7, ...(error === undefined ? {} : { error }) },
  })
  const events = [cancel(1, "cancel_started")]
  const buffer = createChatRenderBuffer()
  const database = fakeDatabase(events)
  const caller = createDatabaseChatCaller(database, { directory: "fixture", file: "conversation.db" }, buffer,
    { databaseReadLimit: 1, pageSize: 2 })
  await caller.restoreLatest()
  expect(buffer.snapshot()).toMatchObject([{ id: "db-row-1", name: "cancel", payload: { status: "running" } }])
  events.push(cancel(2, "cancel_finished"))
  await caller.refreshAfterAppend(2n)
  expect(buffer.snapshot()).toMatchObject([{ id: "db-row-1", name: "cancel", payload: { status: "completed" } }])
  const error = { source: "sandbox", operation: "close", type: "system_error",
    message: "native cleanup failed", data: [{ code: 5 }], causes: [] }
  events.push(cancel(3, "cancel_started"), cancel(4, "cancel_failed", error))
  const restored = createChatRenderBuffer()
  await createDatabaseChatCaller(database, { directory: "fixture", file: "conversation.db" }, restored,
    { databaseReadLimit: 1, pageSize: 2 }).restoreLatest()
  expect(restored.snapshot()).toMatchObject([
    { id: "db-row-1", name: "cancel", payload: { status: "completed" } },
    { id: "db-row-3", name: "cancel", payload: { status: "failed", error } },
  ])
})

test("newer paging updates an existing Cancel row without duplicating its terminal event", async () => {
  const started: RuntimeEvent = {
    kind: "event", row_position: 1n, sequence: 1, timestamp_ms: 1, source: "sessions_v2",
    type: "cancel_started", level: 2, references: [], data: { command_id: 3 },
  }
  const events = [started]
  const buffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events), { directory: "fixture", file: "conversation.db" }, buffer,
    { databaseReadLimit: 1, pageSize: 1 })
  await caller.restoreLatest()
  events.push({ ...started, row_position: 2n, sequence: 2, type: "cancel_finished" })
  caller.requestBuffer.push({ type: "page", direction: "newer", requestId: 18 })
  await settle()
  expect(buffer.snapshot()).toMatchObject([{ id: "db-row-1", name: "cancel", payload: { status: "completed" } }])
})

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Bun.sleep(1)
}

test("database chat caller restores latest and pages both directions", async () => {
  const database = fakeDatabase(Array.from({ length: 400 }, (_, index) => userEvent(index + 1)))
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    database,
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
    { pageSize: 120, maxPages: 2, databaseReadLimit: 120 },
  )

  await caller.restoreLatest()
  expect(rows(renderBuffer.snapshot())).toEqual(Array.from({ length: 120 }, (_, index) => 281 + index))

  caller.requestBuffer.push({ type: "page", requestId: 1, direction: "older" })
  await settle()
  expect(rows(renderBuffer.snapshot())).toEqual(Array.from({ length: 240 }, (_, index) => 161 + index))

  caller.requestBuffer.push({ type: "page", requestId: 2, direction: "older" })
  await settle()
  expect(rows(renderBuffer.snapshot())).toEqual(Array.from({ length: 240 }, (_, index) => 41 + index))

  caller.requestBuffer.push({ type: "page", requestId: 3, direction: "newer" })
  await settle()
  expect(rows(renderBuffer.snapshot())).toEqual(Array.from({ length: 240 }, (_, index) => 161 + index))
})

test("refreshAfterAppend does not jump an older render window back to latest", async () => {
  const events = Array.from({ length: 400 }, (_, index) => userEvent(index + 1))
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
    { pageSize: 120, maxPages: 2, databaseReadLimit: 120 },
  )

  await caller.restoreLatest()
  caller.requestBuffer.push({ type: "page", requestId: 1, direction: "older" })
  await settle()
  caller.requestBuffer.push({ type: "page", requestId: 2, direction: "older" })
  await settle()
  const before = rows(renderBuffer.snapshot())

  events.push(userEvent(401))
  await caller.refreshAfterAppend(401n)
  expect(rows(renderBuffer.snapshot())).toEqual(before)
})

test("latest refresh diffs rows without clearing or remounting overlap", async () => {
  const events = [userEvent(1), userEvent(2), userEvent(3)]
  const renderBuffer = createChatRenderBuffer()
  const changes: ChatRenderBufferChange[] = []
  renderBuffer.subscribe((change) => changes.push(change))
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
    { pageSize: 3, maxPages: 2, databaseReadLimit: 3 },
  )

  await caller.restoreLatest()
  const before = [...renderBuffer.snapshot()]
  changes.length = 0

  events.push(userEvent(4))
  await caller.refreshLatest()

  const after = renderBuffer.snapshot()
  expect(rows(after)).toEqual([2, 3, 4])
  expect(after[0]).toBe(before[1])
  expect(after[1]).toBe(before[2])
  expect(changes).toHaveLength(1)
  expect(changes[0]).toMatchObject({
    type: "batch",
    mutations: [
      { type: "trim_start", count: 1 },
      { type: "append" },
    ],
  })
  if (changes[0]?.type === "batch") {
    expect(changes[0].mutations.some((mutation) => mutation.type === "clear")).toBe(false)
  }
})

test("database events map to semantic ChatContainer render items", async () => {
  const events: RuntimeEvent[] = [
    userEvent(1),
    {
      ...userEvent(2),
      source: "provider",
      type: "reasoning_snapshot",
      data: { phase: "request", reasoning: "thinking" },
    },
    {
      ...userEvent(3),
      source: "provider",
      type: "content_snapshot",
      data: { phase: "request", content: "reply" },
    },
    {
      ...userEvent(4),
      source: "provider",
      type: "summary_snapshot",
      data: { phase: "summary", content: "compacted" },
    },
  ]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([
    { type: "user", content: "user-1" },
    { type: "thinking", content: "thinking" },
    { type: "reply", content: "reply" },
    { type: "tool", name: "summary", payload: { status: "completed" } },
  ])
})

test("compaction starts as a running tool and finishes in the same row on summary_snapshot", async () => {
  const stream = [{ type: "stream_id", value: "provider-summary-1" }]
  const started: RuntimeEvent = {
    ...userEvent(2),
    source: "provider",
    type: "started",
    timestamp_ms: 1000n,
    references: stream,
    data: { phase: "summary" },
  }
  const snapshot: RuntimeEvent = {
    ...userEvent(3),
    source: "provider",
    type: "summary_snapshot",
    timestamp_ms: 4300n,
    references: stream,
    data: { phase: "summary", content: "compacted", seconds: 3 },
  }
  const events = [userEvent(1), started]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot().at(-1)).toMatchObject({
    id: "db-row-2",
    type: "tool",
    name: "summary",
    payload: { status: "running", startedAtMs: 1000 },
  })

  events.push(snapshot)
  await caller.refreshLatest()
  expect(renderBuffer.snapshot()).toHaveLength(2)
  expect(renderBuffer.snapshot().at(-1)).toMatchObject({
    id: "db-row-2",
    type: "tool",
    name: "summary",
    payload: { status: "completed", seconds: 3 },
  })

  // A page containing only the completed snapshot still reconstructs a
  // completed tool with its persisted duration rather than a running timer.
  expect(renderItemFromDatabaseEvent(snapshot)).toMatchObject({
    id: "db-row-3",
    type: "tool",
    name: "summary",
    payload: { status: "completed", seconds: 3 },
  })
})

test("summary projection prefers native compaction duration over late event timestamps", async () => {
  const stream = [{ type: "stream_id", value: "delayed-summary" }]
  const started: RuntimeEvent = { ...userEvent(2), source: "provider", type: "started",
    timestamp_ms: 200_000n, references: stream,
    data: { phase: "summary", started_at_ms: 1000 } }
  const snapshot: RuntimeEvent = { ...userEvent(3), source: "provider", type: "summary_snapshot",
    timestamp_ms: 203_200n, references: stream,
    data: { phase: "summary", content: "done", duration_ms: 198_500 } }
  const buffer = createChatRenderBuffer()
  await createDatabaseChatCaller(fakeDatabase([userEvent(1), started, snapshot]),
    { directory: "fixture", file: "conversation.db" }, buffer).restoreLatest()
  expect(buffer.snapshot().at(-1)).toMatchObject({
    type: "tool", name: "summary", payload: { status: "completed", seconds: 198 },
  })
  expect(renderItemFromDatabaseEvent(started)).toMatchObject({
    payload: { status: "running", startedAtMs: 1000 },
  })
  expect(renderItemFromDatabaseEvent(snapshot)).toMatchObject({
    payload: { status: "completed", seconds: 198 },
  })
})

test("reasoning timing stays invisible until the complete reasoning snapshot", async () => {
  const startedAt = Date.now() - 12500
  const references = [{ type: "stream_id", value: "provider-thinking-1" }]
  const reasoningStarted: RuntimeEvent = {
    ...userEvent(2),
    source: "provider",
    type: "reasoning_started",
    timestamp_ms: BigInt(startedAt + 100),
    references,
    data: { phase: "request", started_at_ms: startedAt },
  }
  const reasoningSnapshot: RuntimeEvent = {
    ...userEvent(3),
    source: "provider",
    type: "reasoning_snapshot",
    timestamp_ms: BigInt(startedAt + 6500),
    references,
    data: { phase: "request", reasoning: "finished reasoning", seconds: 7 },
  }
  const events = [userEvent(1), reasoningStarted]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toHaveLength(1)
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toEqual([])

  const inProgressReload = createChatRenderBuffer()
  await createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    inProgressReload,
  ).restoreLatest()
  expect(inProgressReload.snapshot()).toHaveLength(1)

  events.push(reasoningSnapshot)
  await caller.refreshLatest()
  expect(renderBuffer.snapshot()).toHaveLength(2)
  expect(renderBuffer.snapshot()[1]).toMatchObject({
    id: "db-row-3", type: "thinking", content: "finished reasoning", seconds: 7,
  })

  const restored = createChatRenderBuffer()
  await createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    restored,
  ).restoreLatest()
  expect(restored.snapshot()[1]).toMatchObject({
    id: "db-row-3", type: "thinking", seconds: 7,
  })
})

test("reasoning_stopped alone cannot create a Thinking row before a late snapshot", async () => {
  const stream = [{ type: "stream_id", value: "provider-2" }]
  const started = {
    ...userEvent(2), source: "provider", type: "reasoning_started",
    timestamp_ms: 10000n, references: stream,
    data: { phase: "request", started_at_ms: 10000 },
  } satisfies RuntimeEvent
  const stopped = {
    ...userEvent(4), source: "provider", type: "reasoning_stopped",
    timestamp_ms: 13300n, references: stream,
    data: { phase: "request", seconds: 3 },
  } satisfies RuntimeEvent
  const snapshot = {
    ...userEvent(5), source: "provider", type: "reasoning_snapshot",
    timestamp_ms: 17000n, references: stream,
    data: { phase: "request", reasoning: "actual reasoning", seconds: 3 },
  } satisfies RuntimeEvent
  const events: RuntimeEvent[] = [userEvent(1), started, {
    ...userEvent(3), source: "sessions_v2", type: "tool_snapshot", data: { ready: false },
  }, stopped]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, renderBuffer)
  await caller.restoreLatest()
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toEqual([])
  events.push(snapshot)
  await caller.refreshLatest()
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toMatchObject([
    { id: "db-row-5", content: "actual reasoning", seconds: 3 },
  ])
})

test("restoring an unfinished compaction uses the persisted start time, not zero", async () => {
  const startedAt = Date.now() - 15000
  const events: RuntimeEvent[] = [userEvent(1), {
    ...userEvent(2),
    source: "provider",
    type: "started",
    timestamp_ms: BigInt(startedAt),
    references: [{ type: "stream_id", value: "summary-reload" }],
    data: { phase: "summary" },
  }]

  for (let reload = 0; reload < 2; reload += 1) {
    const renderBuffer = createChatRenderBuffer()
    const caller = createDatabaseChatCaller(
      fakeDatabase(events),
      { directory: "fixture", file: "conversation.db" },
      renderBuffer,
    )
    await caller.restoreLatest()
    const item = renderBuffer.snapshot()[1]
    expect(item).toMatchObject({
      type: "tool",
      name: "summary",
      payload: { status: "running", startedAtMs: startedAt },
    })
    if (item?.type !== "tool" || item.name !== "summary" || item.payload.status !== "running") {
      throw new Error("Expected running summary after reload")
    }
    expect(item.payload.seconds).toBeGreaterThanOrEqual(15)
    expect(item.payload.seconds).toBeLessThan(17)
  }
})

test("tool result restores glob UI from tool_snapshot even across DB pages", async () => {
  const toolCall = {
    id: "call-glob-1",
    type: "function",
    function: {
      name: "glob",
      arguments: JSON.stringify({
        pattern: "src/**/*.ts",
        path: "D:/repo",
      }),
    },
  }
  const events: RuntimeEvent[] = [
    {
      ...userEvent(1),
      source: "sessions_v2",
      type: "tool_snapshot",
      data: {
        turn_id: 1,
        tool_index: 0,
        tool_call: toolCall,
        ready: true,
      },
    },
    {
      ...userEvent(2),
      source: "sessions_v2",
      type: "tool_result",
      data: {
        call_id: "call-glob-1",
        result: {
          role: "tool",
          tool_call_id: "call-glob-1",
          content: JSON.stringify({
            version: 1,
            tool: {
              type: "function",
              function: { name: "glob" },
            },
            call_id: "call-glob-1",
            results: [
              {
                ok: true,
                value: {
                  title: "D:/repo",
                  output: "D:/repo/src/a.ts",
                  metadata: { count: 1, truncated: false },
                },
                error: null,
              },
            ],
          }),
        },
      },
    },
  ]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
    { pageSize: 1, maxPages: 2, databaseReadLimit: 1 },
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([
    {
      type: "tool",
      name: "glob",
      payload: {
        pattern: "src/**/*.ts",
        path: "D:/repo",
        success: true,
        result: {
          metadata: { count: 1, truncated: false },
          output: "D:/repo/src/a.ts",
        },
      },
    },
  ])
})

test("Shell result restores command, description and ANSI output from DB across pages", async () => {
  const colored = "\x1b[32mPASS\x1b[0m\n"
  const toolCall = {
    id: "call-shell-1",
    type: "function",
    function: {
      name: "Shell",
      arguments: JSON.stringify({
        command: "npm test",
        description: "Run unit tests",
        shell: "pwsh",
      }),
    },
  }
  const events: RuntimeEvent[] = [
    {
      ...userEvent(1),
      source: "sessions_v2",
      type: "tool_snapshot",
      data: { ready: true, tool_call: toolCall },
    },
    {
      ...userEvent(2),
      source: "sessions_v2",
      type: "tool_result",
      data: {
        call_id: "call-shell-1",
        result: {
          role: "tool",
          tool_call_id: "call-shell-1",
          content: JSON.stringify({
            version: 1,
            call_id: "call-shell-1",
            results: [{
              ok: true,
              value: {
                output: "PASS\n",
                ansiOutput: colored,
                metadata: { terminalOutput: colored, exitCode: 0 },
              },
              error: null,
            }],
          }),
        },
      },
    },
  ]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, renderBuffer,
    { pageSize: 1, maxPages: 2, databaseReadLimit: 1 })

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toEqual([{
    id: "db-row-2",
    type: "tool",
    name: "Shell",
    payload: {
      command: "npm test",
      description: "Run unit tests",
      output: colored,
    },
  }])

  const snapshotBuffer = createChatRenderBuffer()
  await createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, snapshotBuffer,
    { pageSize: 1, maxPages: 2, databaseReadLimit: 1 }).restoreLatest()
  expect(snapshotBuffer.snapshot()).toEqual(renderBuffer.snapshot())
})

test("Shell live DB refresh uses the same result path and handles plain output and errors", async () => {
  const toolCall = (id: string, command: string) => ({
    id,
    type: "function",
    function: { name: "Shell", arguments: { command, description: "Inspect shell" } },
  })
  const snapshot = (row: number, call: ReturnType<typeof toolCall>): RuntimeEvent => ({
    ...userEvent(row),
    source: "sessions_v2",
    type: "tool_snapshot",
    data: { ready: true, tool_call: call },
  })
  const result = (row: number, id: string, content: unknown): RuntimeEvent => ({
    ...userEvent(row),
    source: "sessions_v2",
    type: "tool_result",
    data: {
      call_id: id,
      result: { role: "tool", tool_call_id: id, content: JSON.stringify(content) },
    },
  })
  const events: RuntimeEvent[] = [userEvent(1)]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, renderBuffer)
  await caller.restoreLatest()

  events.push(snapshot(2, toolCall("shell-plain", "pwd")))
  events.push(result(3, "shell-plain", {
    results: [{ ok: true, value: { output: "D:/repo" } }],
  }))
  await caller.refreshAfterAppend(3n)
  expect(renderBuffer.snapshot().at(-1)).toMatchObject({
    type: "tool", name: "Shell",
    payload: { command: "pwd", description: "Inspect shell", output: "D:/repo" },
  })

  events.push(snapshot(4, toolCall("shell-error", "invalid-command")))
  events.push(result(5, "shell-error", {
    ok: false, error: {
      source: "Shell", operation: "select_shell", type: "dependency_error",
      message: "Shell 'pwsh' executable not found", data: [], causes: [],
    },
  }))
  await caller.refreshAfterAppend(5n)
  expect(renderBuffer.snapshot().at(-1)).toMatchObject({
    type: "tool", name: "Shell",
    payload: {
      command: "invalid-command",
      description: "Inspect shell",
      output: "Shell 'pwsh' executable not found",
    },
  })
})

test("restore skips webfetch tool snapshots and results", async () => {
  const events: RuntimeEvent[] = [
    {
      ...userEvent(1),
      source: "sessions_v2",
      type: "tool_snapshot",
      data: {
        turn_id: 1,
        tool_index: 0,
        ready: true,
        tool_call: {
          id: "call-web-1",
          type: "function",
          function: {
            name: "webfetch",
            arguments: JSON.stringify({ url: "https://example.com" }),
          },
        },
      },
    },
    {
      ...userEvent(2),
      source: "sessions_v2",
      type: "tool_result",
      data: {
        call_id: "call-web-1",
        result: {
          role: "tool",
          tool_call_id: "call-web-1",
          content: JSON.stringify({
            version: 1,
            call_id: "call-web-1",
            results: [{ ok: true, value: { output: "ignored" }, error: null }],
          }),
        },
      },
    },
    userEvent(3),
  ]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([
    { type: "user", content: "user-3" },
  ])
})

test("restore renders unified web tool failures", async () => {
  const events: RuntimeEvent[] = [
    {
      ...userEvent(1),
      source: "sessions_v2",
      type: "tool_snapshot",
      data: {
        turn_id: 1,
        tool_index: 0,
        ready: true,
        tool_call: {
          id: "call-web-new-1",
          type: "function",
          function: {
            name: "web",
            arguments: JSON.stringify({ action: "search", query: "example query" }),
          },
        },
      },
    },
    {
      ...userEvent(2),
      source: "sessions_v2",
      type: "tool_result",
      data: {
        call_id: "call-web-new-1",
        result: {
          role: "tool",
          tool_call_id: "call-web-new-1",
          content: JSON.stringify({
            version: 1,
            call_id: "call-web-new-1",
            results: [{
              ok: false,
              value: null,
              error: {
                source: "tool_runtime",
                operation: "dispatch_tool",
                type: "configuration_error",
                message: "Tool is not registered",
                data: [{ tool: "web" }],
                causes: [],
              },
            }],
          }),
        },
      },
    },
  ]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([
    {
      type: "tool",
      name: "web",
      payload: {
        action: "search",
        target: "example query",
        success: false,
        result: null,
        failureMessage: "Tool is not registered",
      },
    },
  ])
})

test("newer paging re-reads DB context for tool_snapshot instead of relying on caller cache", async () => {
  const snapshot: RuntimeEvent = {
    ...userEvent(2),
    source: "sessions_v2",
    type: "tool_snapshot",
    data: {
      turn_id: 1,
      tool_index: 0,
      ready: true,
      tool_call: {
        id: "call-grep-1",
        type: "function",
        function: {
          name: "grep",
          arguments: JSON.stringify({
            pattern: "needle",
            path: "src",
            include: "*.ts",
          }),
        },
      },
    },
  }
  const result: RuntimeEvent = {
    ...userEvent(4),
    source: "sessions_v2",
    type: "tool_result",
    data: {
      call_id: "call-grep-1",
      result: {
        role: "tool",
        tool_call_id: "call-grep-1",
        content: JSON.stringify({
          version: 1,
          call_id: "call-grep-1",
          results: [
            {
              ok: true,
              value: {
                title: "grep",
                output: "src/a.ts:10:needle",
                metadata: { matches: 1, truncated: false },
              },
              error: null,
            },
          ],
        }),
      },
    },
  }
  const database = fakeDatabase([
    userEvent(1),
    snapshot,
    userEvent(3),
    result,
    userEvent(5),
  ])
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(
    database,
    { directory: "fixture", file: "conversation.db" },
    renderBuffer,
    { pageSize: 1, maxPages: 1, databaseReadLimit: 1 },
  )

  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([{ type: "user", content: "user-5" }])

  caller.requestBuffer.push({ type: "page", requestId: 1, direction: "older" })
  await settle()
  expect(renderBuffer.snapshot()).toMatchObject([
    {
      type: "tool",
      name: "grep",
      payload: {
        pattern: "needle",
        path: "src",
        include: ["*.ts"],
      },
    },
  ])

  caller.requestBuffer.push({ type: "page", requestId: 2, direction: "older" })
  await settle()
  expect(renderBuffer.snapshot()).toMatchObject([{ type: "user", content: "user-3" }])

  caller.requestBuffer.push({ type: "page", requestId: 3, direction: "newer" })
  await settle()
  expect(renderBuffer.snapshot()).toMatchObject([
    {
      type: "tool",
      name: "grep",
      payload: {
        pattern: "needle",
        path: "src",
        include: ["*.ts"],
      },
    },
  ])
})

test("compaction failure stops the timer even without a summary snapshot", async () => {
  const startedAt = Date.now() - 5000
  const events: RuntimeEvent[] = [
    {
      ...userEvent(1), source: "provider", type: "started",
      timestamp_ms: BigInt(startedAt),
      references: [{ type: "stream_id", value: "summary-stream" }],
      data: { phase: "summary" },
    },
    {
      ...userEvent(2), source: "sessions_v2", type: "request_failed", level: 4,
      timestamp_ms: BigInt(startedAt + 4100),
      references: [],
      data: { error: { source: "sessions_v2", operation: "request", type: "dependency_error",
        message: "Summary request failed", data: [], causes: [] } },
    },
  ]
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase(events),
    { directory: "fixture", file: "conversation.db" }, renderBuffer)
  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([{
    type: "tool", name: "summary", payload: { status: "failed", seconds: 4 },
  }])

  // A provider finished event alone is not compaction success: the provider
  // validates that a non-empty summary/usage was actually received afterwards.
  const transportFinished: RuntimeEvent = {
    ...userEvent(2), source: "provider", type: "finished",
    timestamp_ms: BigInt(startedAt + 3000),
    references: [{ type: "stream_id", value: "summary-stream" }],
    data: { phase: "summary" },
  }
  const restored = createChatRenderBuffer()
  await createDatabaseChatCaller(fakeDatabase([events[0]!, transportFinished, {
    ...events[1]!, row_position: 3n,
  }]),
    { directory: "fixture", file: "conversation.db" }, restored).restoreLatest()
  expect(restored.snapshot()).toMatchObject([{
    type: "tool", name: "summary", payload: { status: "failed", seconds: 4 },
  }])
})

test("a partial summary followed by failure is not shown as successfully compacted", async () => {
  const startedAt = Date.now() - 5000
  const started: RuntimeEvent = {
    ...userEvent(1), source: "provider", type: "started", timestamp_ms: BigInt(startedAt),
    references: [{ type: "stream_id", value: "summary-stream" }], data: { phase: "summary" },
  }
  const snapshot: RuntimeEvent = {
    ...userEvent(2), source: "provider", type: "summary_snapshot", timestamp_ms: BigInt(startedAt + 2000),
    references: started.references, data: { phase: "summary", content: "partial" },
  }
  const failed: RuntimeEvent = {
    ...userEvent(3), source: "provider", type: "failed", level: 4,
    timestamp_ms: BigInt(startedAt + 3100), references: started.references,
    data: { phase: "summary", error: { source: "provider", operation: "request",
      type: "http_error", message: "stream interrupted", data: [], causes: [] } },
  }
  const renderBuffer = createChatRenderBuffer()
  const caller = createDatabaseChatCaller(fakeDatabase([started, snapshot, failed]),
    { directory: "fixture", file: "conversation.db" }, renderBuffer)
  await caller.restoreLatest()
  expect(renderBuffer.snapshot()).toMatchObject([{
    type: "tool", name: "summary", payload: { status: "failed", seconds: 3 },
  }])

  const completedBuffer = createChatRenderBuffer()
  const finished: RuntimeEvent = {
    ...userEvent(4), source: "provider", type: "finished", references: started.references,
    data: { phase: "summary" },
  }
  await createDatabaseChatCaller(fakeDatabase([started, snapshot, finished, {
    ...failed, row_position: 5n, source: "sessions_v2", type: "request_failed", references: [],
  }]), { directory: "fixture", file: "conversation.db" }, completedBuffer).restoreLatest()
  expect(completedBuffer.snapshot()).toMatchObject([{
    type: "tool", name: "summary", payload: { status: "completed", seconds: 2 },
  }])
})
