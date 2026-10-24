import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { restoreRuntimeState } from "../src/backend/runtime_state_restore.js"

type Todo = { content: string; status: string; priority: string }
const todo = (status = "pending"): Todo[] => [{ content: "Durable task", status, priority: "high" }]
function resultEvent(todos: Todo[], index: number, ok = true, name = "todowrite") {
  return { kind: "event", sequence: index, timestamp_ms: index, source: "sessions_v2",
    type: "tool_result", level: 2, references: [], data: { call_id: `todo-${index}`,
      result: { role: "tool", tool_call_id: `todo-${index}`, content: JSON.stringify({
        version: 1, tool: { type: "function", function: { name } }, call_id: `todo-${index}`,
        results: [ok ? { ok: true, error: null, value: { metadata: { todos } } }
          : { ok: false, value: null, error: { message: "failed write" } }],
      }) } } }
}
function decode(text: string) {
  return text === "" ? { terminals: [], todos: undefined }
    : JSON.parse(text.slice("<runtime_state>\n".length, -"\n</runtime_state>".length)) as { todos?: Todo[] }
}

test("backend cold restore uses real DB across pages, skips failed/non-todo results, and copies live updates into RAM", async () => {
  const audit = resolve(import.meta.dir, "../../../.verify-audit")
  await mkdir(audit, { recursive: true })
  const directory = await mkdtemp(join(audit, "runtime-todos-"))
  const store = createConversationStore()
  const location = { directory, file: "events.sqlite" }
  const invoke = async (name: string, input: Record<string, unknown>) => {
    const reply = await store.invoke(name, { ...location, ...input })
    if (reply.error !== null) throw reply.error
    return reply.value
  }
  try {
    await invoke("append", { event: resultEvent(todo(), 1) })
    // More than one raw page, deliberately no rendered transcript/cache.
    const filler = Array.from({ length: 140 }, (_, index) => ({
      kind: "event", sequence: index + 2, timestamp_ms: index + 2, source: "provider",
      type: "status", level: 2, references: [], data: { response: "content" },
    }))
    await invoke("append_batch", { events: filler })
    await invoke("append", { event: resultEvent([], 142, false) })
    await invoke("append", { event: resultEvent(todo("completed"), 143, true, "other_tool") })
    let reads = 0
    const restored = await restoreRuntimeState(cursor => { reads++; return invoke("read_event_page", cursor) })
    expect(reads).toBe(2)
    expect(decode(restored.snapshot(0).text).todos).toEqual(todo())
    const frozen = restored.snapshot(0)
    // A successful write wins immediately, before the DB lane has flushed it.
    restored.acceptTodoResult(resultEvent(todo("completed"), 144).data.result)
    expect(restored.snapshot(0).text).toBe("")
    expect(decode(frozen.text).todos).toEqual(todo())
    // An actual process restart restores only committed state, not volatile RAM.
    const restarted = await restoreRuntimeState(cursor => invoke("read_event_page", cursor))
    expect(decode(restarted.snapshot(0).text).todos).toEqual(todo())
    await invoke("append", { event: resultEvent(todo("completed"), 144) })
    const completed = await restoreRuntimeState(cursor => invoke("read_event_page", cursor))
    expect(completed.snapshot(0).text).toBe("") // Must not revive an older pending list.
    await invoke("append", { event: resultEvent([], 145) })
    const cleared = await restoreRuntimeState(cursor => invoke("read_event_page", cursor))
    expect(cleared.snapshot(0).text).toBe("")
    const other = await restoreRuntimeState(cursor => store.invoke("read_event_page", {
      directory, file: "other.sqlite", ...cursor,
    }).then(reply => { if (reply.error !== null) throw reply.error; return reply.value }))
    expect(other.snapshot(0).text).toBe("")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("backend restore propagates original DB errors and rejects non-advancing pages", async () => {
  const original = { source: "database", operation: "read_event_page", type: "system_error",
    message: "fixture", data: [{ code: 17 }], causes: [] }
  try { await restoreRuntimeState(() => Promise.reject(original)); throw Error("Expected DB failure") }
  catch (cause) { expect(cause).toBe(original) }
  await expect(restoreRuntimeState(() => Promise.resolve({ events: [], has_older: true })))
    .rejects.toMatchObject({ operation: "restore_runtime_todos" })
})
