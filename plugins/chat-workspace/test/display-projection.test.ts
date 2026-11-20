import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDisplayProjection, displayPayloadTypes, isDisplayTool, isDisplayEvent, type DisplayEvent } from "../../../backend/src/backend/display_projection.js"
import { isRenderItem, object, type ChatRenderItem } from "@hh/desktop-protocol"

const store = createConversationStore()
const document: unknown = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))

test("payload selection follows public tool DSL selectors and retains chat/cancel payloads", () => {
  if (!object(document) || !object(document.events)) throw Error("Missing DSL event selectors")
  const custom = { ...document, events: { ...document.events,
    snapshot: { match: { source: "sessions_v2", type: "custom_snapshot" } },
    result: { match: { source: "sessions_v2", type: "custom_result" } } } }
  const types = displayPayloadTypes(custom)
  for (const type of ["custom_snapshot", "custom_result", "user_message", "content_snapshot", "reasoning_snapshot", "cancel_failed"])
    expect(types).toContain(type)
  expect(types).not.toContain("command_finished")
  expect(types).not.toContain("tool_snapshot")
})

function requireObject(value: unknown): Record<string, unknown> {
  if (!object(value)) throw Error("Expected an object from Database")
  return value
}

test("user message timestamp comes from the existing DB event without a second store", async () => {
  const projector = createDisplayProjection("owner", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  await projector.event({
    row_position: 1, timestamp_ms: "1793254898675", source: "host_desktop", type: "user_message",
    references: [], data: { input_id: "send-1", content: "Nội dung từ DB" },
  })
  expect(projector.changes().rows).toEqual([{ id: "send-1", row: {
    id: "send-1", inputId: "send-1", type: "user", content: "Nội dung từ DB",
    timestampMs: 1793254898675, sendId: "legacy-history",
  } }])
})

test("restored display history ignores only explicitly failed user rows", async () => {
  const projector = createDisplayProjection("owner", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  const create = (position: number, inputId: string,
    failed?: boolean, stage?: string) => ({
    row_position: position, timestamp_ms: "1793254898675",
    source: "host_desktop", type: "user_message", references: [],
    data: { input_id: inputId, content: inputId,
      ...(failed === undefined ? {} : { user_message_failed: failed }),
      ...(stage === undefined ? {} : { user_message_failure_stage: stage }) },
  })
  await projector.event(create(1, "failed", true, "before_request"))
  await projector.event(create(2, "success"))
  await projector.event(create(3, "explicit-success", false))
  await projector.event(create(4, "legacy-started-failure", true))
  expect(projector.changes().rows.map(item => item.id))
    .toEqual(["success", "explicit-success", "legacy-started-failure"])
})
function requireString(value: Record<string, unknown>, field: string): string {
  if (typeof value[field] !== "string") throw Error(`Invalid Database field ${field}`)
  return value[field]
}
function requireEvents(value: unknown): DisplayEvent[] {
  if (!Array.isArray(value)) throw Error("Expected an event list")
  const items: unknown[] = value
  if (!items.every(isDisplayEvent)) throw Error("Malformed event list")
  return items
}
function requirePage(value: unknown): { rows: { id: string; row: ChatRenderItem }[] } {
  const source = requireObject(value)
  if (!Array.isArray(source.rows)) throw Error("Expected display page rows")
  const items: unknown[] = source.rows
  const rows = items.map(item => {
    if (!object(item) || typeof item.id !== "string" || !isRenderItem(item.row)
      || item.row.id !== item.id) throw Error("Invalid display page row")
    return { id: item.id, row: item.row }
  })
  return { rows }
}
function toolStatus(row: ChatRenderItem | undefined): "running" | "completed" | "failed" | undefined {
  return row?.type === "tool" ? row.lifecycle?.status : undefined
}
function requireDelta(value: unknown) {
  const source = requireObject(value)
  if (source.mode !== "delta" || !Array.isArray(source.terminals)) throw Error("Invalid delta envelope")
  const terminalItems: unknown[] = source.terminals
  const terminals = terminalItems.map(item => {
    if (!object(item) || typeof item.terminal_id !== "string"
      || typeof item.command_id !== "number" || !Number.isSafeInteger(item.command_id)
      || typeof item.revision !== "string") throw Error("Invalid terminal delta")
    return { terminal_id: item.terminal_id, command_id: item.command_id, revision: item.revision }
  })
  return { events: requireEvents(source.events), terminals,
    cached_position: requireString(source, "cached_position"),
    cached_terminal_revision: requireString(source, "cached_terminal_revision"),
    mutation_epoch: requireString(source, "mutation_epoch") }
}

test("persisted partial edit_file result projects successful edits without enabling failed diffs", async () => {
  const edits = [
    { path: "src/a.ts", old_content: "one", new_content: "two" },
    { path: "src/b.ts", old_content: "missing", new_content: "bad" },
    { path: "src/a.ts", old_content: "two", new_content: "three" },
  ]
  const successful = [0, 2].map(index => ({
    index, result: { path: edits[index]!.path, ok: true, note: "none" },
  }))
  const nativeError = {
    source: "tool_runtime", operation: "invoke", type: "dependency_error",
    message: "Tool result entry failed",
    data: [{ successful_results: successful, failed_result_indexes: [1] }],
    causes: [{ source: "edit_file", operation: "edit", type: "edit_rejected",
      message: "old_data_not_found", data: [{ path: edits[1]!.path }], causes: [] }],
  }
  const projector = createDisplayProjection("owner", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  const base = (row_position: number, type: string, data: unknown): DisplayEvent => ({
    row_position, timestamp_ms: 1760000000000 + row_position, source: "sessions_v2", type, data,
    references: [{ type: "desktop_run_id", value: "batch-run" }],
  })
  await projector.event(base(1, "tool_snapshot", {
    turn_id: 1, tool_index: 0, ready: true, tool_call: {
      id: "batch-edit", function: { name: "edit_file", arguments: JSON.stringify({ edits }) },
    },
  }))
  await projector.event(base(2, "tool_result", { call_id: "batch-edit", result: {
    tool_call_id: "batch-edit",
    content: JSON.stringify({ version: 1, call_id: "batch-edit", results: [
      { ok: false, value: null, error: nativeError },
    ] }),
  } }))
  const changes = projector.changes()
  expect(changes.rows).toHaveLength(1)
  const row = changes.rows[0]!.row
  expect(row.type).toBe("tool")
  if (row.type !== "tool") return
  expect(row.name).toBe("edit_file")
  expect(row.lifecycle?.status).toBe("completed")
  expect(row.payload).toMatchObject({ success: false, successfulEdits: successful })
  expect(row.payload).not.toHaveProperty("results")
  expect(changes.tools[0]?.result).toMatchObject({ success: false })
})

test("persisted write batch retains individual completed paths despite one failure", async () => {
  const writes = [
    { filePath: "src/a.ts", content: "one" },
    { filePath: "src/b.ts", content: "denied" },
    { filePath: "src/a.ts", content: "three" },
  ]
  const successful = [0, 2].map(index => ({
    index, result: { filePath: writes[index]!.filePath, ok: true,
      output: "Wrote file successfully." },
  }))
  const nativeError = {
    source: "tool_runtime", operation: "invoke", type: "dependency_error",
    message: "Tool result entry failed",
    data: [{ successful_results: successful, failed_result_indexes: [1] }],
    causes: [{ source: "write", operation: "write", type: "system_error",
      message: "Access denied", data: [{ filePath: "src/b.ts" }], causes: [] }],
  }
  const projector = createDisplayProjection("owner", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  const base = (row_position: number, type: string, data: unknown): DisplayEvent => ({
    row_position, timestamp_ms: 1760000000000 + row_position, source: "sessions_v2", type, data,
    references: [{ type: "desktop_run_id", value: "write-run" }],
  })
  await projector.event(base(1, "tool_snapshot", {
    turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "batch-write", function: { name: "write", arguments: JSON.stringify({ writes }) } },
  }))
  await projector.event(base(2, "tool_result", { call_id: "batch-write", result: {
    tool_call_id: "batch-write",
    content: JSON.stringify({ version: 1, call_id: "batch-write", results: [
      { ok: false, value: null, error: nativeError },
    ] }),
  } }))
  const changes = projector.changes()
  expect(changes.rows).toHaveLength(1)
  const row = changes.rows[0]!.row
  expect(row.type).toBe("tool")
  if (row.type !== "tool") return
  expect(row.name).toBe("write")
  expect(row.lifecycle?.status).toBe("completed")
  expect(row.payload).toMatchObject({ success: false, writes, successfulWrites: successful })
  expect(row.payload).not.toHaveProperty("results")
})

test("durable incremental replay equals full replay for Web Search and PTY, without full-history reads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-history-incremental-")), file = "conversation.db", owner = "conversation-1"
  try {
    let reads = 0
    const db = async (name: string, additional: Record<string, unknown> = {}) => {
      if (name === "read_all") reads++
      const output = await store.invoke(name, { directory: dir, file, ...additional })
      if (output.error !== null) throw Error(`${name}: ${JSON.stringify(output.error)}`)
      return output.value
    }
    let sequence = 0
    const event = (source: string, type: string, data: unknown) => ({
      kind: "event", source, type, data, sequence: BigInt(++sequence),
      timestamp_ms: BigInt(1760000000000 + sequence), level: 2,
      references: [{ type: "desktop_run_id", value: "send-1" }, { type: "stream_id", value: "provider-1" }],
    })
    const user = event("host_desktop", "user_message", { content: "AI news", input_id: "user-1", model_id: "m" })
    await db("append", { event: user })
    const makeProjector = (initial: boolean) => createDisplayProjection(owner, document, {
      tool: async identity => {
        if (initial) return null
        const raw = await db("read_display_cache_tool", identity)
        if (raw === null) return null
        if (!isDisplayTool(raw)) throw Error("Invalid tool cache")
        return raw
      },
      row: async id => {
        if (initial) return null
        const raw = await db("read_display_cache_row", { row_id: id })
        if (raw === null) return null
        if (!isRenderItem(raw)) throw Error("Invalid cache row")
        return raw
      },
      terminal: async (terminalId, commandId) => {
        const raw = await db("read_terminal_stream", { terminal_id: terminalId, command_id: commandId })
        if (!object(raw) || typeof raw.ansiBase64 !== "string" || typeof raw.completed !== "boolean")
          throw Error("Invalid PTY data")
        return { ansiBase64: raw.ansiBase64, completed: raw.completed }
      },
    })
    const baselineVersion = requireObject(await db("read_display_cache_version"))
    const firstEvents = requireEvents(await db("read_all"))
    const first = makeProjector(true)
    for (const e of firstEvents) await first.event(e)
    await db("replace_display_cache", { revision: requireString(baselineVersion, "source_revision"),
      rows: first.changes().rows, tools: first.changes().tools,
      through_position: String(firstEvents.at(-1)?.row_position ?? 0),
      mutation_epoch: requireString(baselineVersion, "mutation_epoch"),
      terminal_revision: requireString(baselineVersion, "terminal_revision") })
    expect(reads).toBe(1)

    const toolEvent = (name: string, id: string, args: object, turn: number) => event("sessions_v2", "tool_snapshot", {
      turn_id: turn, tool_index: 0, ready: true, tool_call: { id, function: { name, arguments: JSON.stringify(args) } },
    })
    const resultEvent = (name: string, id: string, value: unknown) => event("sessions_v2", "tool_result", {
      call_id: id, result: { tool_call_id: id,
        content: JSON.stringify({ version: 1, tool: name, call_id: id, results: [{ ok: true, value, error: null }] }) },
    })
    const searchValue = { action: "search", query: "AI today", engine: "bing", engines: ["bing"],
      results: [{ title: "AI latest", url: "https://example.test", snippet: "test" }] }
    // Each call is persisted separately; rebooting after the result append
    // must not leave the web row running or lose the AI reply that follows.
    await db("append", { event: toolEvent("web", "web-1", { action: "search", query: "AI today" }, 1) })
    const replay = async () => {
      const delta = requireDelta(await db("read_display_cache_delta", { limit: 3 }))
      const incremental = makeProjector(false)
      for (const e of delta.events) await incremental.event(e)
      for (const terminal of delta.terminals) await incremental.terminal(terminal)
      const updates = incremental.changes()
      await db("apply_display_cache_delta", { expected_position: delta.cached_position,
        through_position: String(delta.events.at(-1)?.row_position ?? delta.cached_position),
        mutation_epoch: delta.mutation_epoch, expected_terminal_revision: delta.cached_terminal_revision,
        through_terminal_revision: delta.terminals.at(-1)?.revision ?? delta.cached_terminal_revision,
        event_count: delta.events.length, terminal_count: delta.terminals.length,
        rows: updates.rows, tools: updates.tools })
    }
    await replay()
    const running = requirePage(await db("read_display_cache_page", { direction: "latest", limit: 100 }))
    const web = running.rows.find(x => x.row.type === "tool" && x.row.name === "web")
    expect(toolStatus(web?.row)).toBe("running")

    await db("append", { event: resultEvent("web", "web-1", searchValue) })
    await replay()
    const afterSearch = requirePage(await db("read_display_cache_page", { direction: "latest", limit: 100 }))
    expect(toolStatus(afterSearch.rows.find(x => x.id === web?.id)?.row)).toBe("completed")
    expect(afterSearch.rows.find(x => x.id === web?.id)?.row.payload).toMatchObject({ result: searchValue })
    expect(afterSearch.rows.map(x => x.id)).toEqual(running.rows.map(x => x.id))

    await db("append", { event: event("provider", "content_snapshot", { phase: "request", content: "Web Search succeeded" }) })
    await replay()
    const afterReply = requirePage(await db("read_display_cache_page", { direction: "latest", limit: 100 }))
    expect(afterReply.rows.at(-1)?.row).toMatchObject({ type: "reply", content: "Web Search succeeded" })

    await db("append", { event: toolEvent("TerminalRun", "terminal-1", { command: "echo hi" }, 2) })
    await replay()
    await db("append", { event: resultEvent("TerminalRun", "terminal-1", { terminal_id: "term-1", command_id: 1 }) })
    await replay()
    const pending = requirePage(await db("read_display_cache_page", { direction: "latest", limit: 100 }))
    const terminalRow = pending.rows.find(x => x.row.type === "tool" && x.row.name === "TerminalRun")
    expect(toolStatus(terminalRow?.row)).toBe("running")
    await db("append_terminal_delta", { stream_id: "pty-1", cursor: 1, terminal_id: "term-1",
      command_id: 1, bytes_base64: Buffer.from("hello\n").toString("base64"), completed: false })
    await replay()
    await db("append_terminal_delta", { stream_id: "pty-1", cursor: 2, terminal_id: "term-1",
      command_id: 1, bytes_base64: "", completed: true })
    await replay()
    const finished = requirePage(await db("read_display_cache_page", { direction: "latest", limit: 100 }))
    const terminalCompleted = finished.rows.find(x => x.id === terminalRow?.id)?.row
    expect(toolStatus(terminalCompleted)).toBe("completed")
    expect(finished.rows.map(x => x.id)).toEqual(pending.rows.map(x => x.id))
    expect(reads).toBe(1)
    // ToolCatalog is lookup-only and has no visual tool row. Legacy
    // bootstrap calls likewise remain correlated but nonvisual in DB history.
    for (const [name, id, turn, args] of [
      ["ToolCatalog", "catalog-1", 3, { action: "list_native" }],
      ["LoadTool", "load-1", 4, { group: "standard" }],
      ["UnloadTool", "unload-1", 5, { group: "standard" }],
    ] as const) {
      await db("append", { event: toolEvent(name, id, args, turn) })
      await replay()
      await db("append", { event: resultEvent(name, id, { status: "ok" }) })
      await replay()
    }
    const afterInternalTools = requirePage(await db("read_display_cache_page", { direction: "latest", limit: 100 }))
    expect(afterInternalTools.rows.map(x => x.id)).toEqual(finished.rows.map(x => x.id))
    expect(reads).toBe(1)
    const version = requireObject(await db("read_display_cache_version"))
    expect(requireString(version, "cached_revision")).toBe(requireString(version, "source_revision"))

    // A historical insertion is a structural mutation, never mistaken for
    // appended data under the old cursor.
    await db("insert_after", { row_position: 1, event: event("provider", "status", { phase: "request" }) })
    const mutated = requireObject(await db("read_display_cache_delta", { limit: 3 }))
    expect(mutated.mode).toBe("rebuild")
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 30000)
