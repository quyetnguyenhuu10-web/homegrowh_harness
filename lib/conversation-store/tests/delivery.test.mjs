import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConversationStore } from "../dist/index.js"
import { readAllEvents, readTerminalStream } from "../dist/store_api.database.support_public.js"

const event = { kind: "event", sequence: 1, timestamp_ms: 2, source: "host", level: 1,
  type: "user_message", references: [], data: { content: "hello", model_id: "test" } }
const store = createConversationStore()
test("delivery receipts prevent duplicate event persistence and reject identity reuse", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-delivery-"))
  try {
    const input = { directory, file: "conversation.db", delivery_id: "run-a:1", event }
    const first = await store.invoke("append_delivery", input)
    assert.equal(first.error, null)
    assert.equal((await store.invoke("append_delivery", input)).value.duplicate, true)
    assert.equal((await readAllEvents(directory, input.file)).length, 1)
    const conflict = await store.invoke("append_delivery", { ...input, event: { ...event, data: { content: "other", model_id: "test" } } })
    assert.equal(conflict.error.type, "state_error")
    assert.equal((await readAllEvents(directory, input.file)).length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("cyclic event data is durably recorded with explicit references and idempotent receipts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-cyclic-delivery-"))
  try {
    const shared = { value: "retained" }
    const graph = { left: shared, right: shared, nested: {} }
    graph.nested.parent = graph
    const input = { directory, file: "conversation.db", delivery_id: "run-cycle:1",
      event: { ...event, data: { content: "hello", model_id: "test", graph, count: 9n } } }
    const first = await store.invoke("append_delivery", input)
    assert.equal(first.error, null)
    assert.deepEqual(first.value, { duplicate: false, stored: true })
    const duplicate = await store.invoke("append_delivery", input)
    assert.equal(duplicate.error, null)
    assert.deepEqual(duplicate.value, { duplicate: true, stored: true })
    const persisted = await readAllEvents(directory, input.file)
    assert.equal(persisted.length, 1)
    assert.deepEqual(persisted[0].data, { content: "hello", model_id: "test", count: 9n,
      graph: { left: { value: "retained" }, right: { value: "retained" },
        nested: { parent: { $hh_type: "circular_reference", path: "#/graph" } } } })
    graph.left.value = "changed"
    const conflict = await store.invoke("append_delivery", input)
    assert.equal(conflict.error.type, "state_error", "receipt identity must still reject changed payloads")
    assert.equal((await readAllEvents(directory, input.file)).length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("PTY persists before finish, retries idempotently and refuses gaps or late bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-pty-delivery-"))
  try {
    const base = { directory, file: "conversation.db", terminal_id: "term-a", command_id: 1, stream_id: "inbox-1" }
    const one = { ...base, cursor: 1, bytes_base64: Buffer.from("\x1b[31m").toString("base64"), completed: false }
    assert.equal((await store.invoke("append_terminal_delta", one)).error, null)
    assert.equal((await readTerminalStream(directory, base.file, "term-a", 1)).completed, false)
    assert.equal((await store.invoke("append_terminal_delta", one)).value.duplicate, true)
    const finish = { ...base, cursor: 3, bytes_base64: "", completed: true }
    assert.equal((await store.invoke("append_terminal_delta", finish)).error.type, "state_error")
    const two = { ...base, cursor: 2, bytes_base64: Buffer.from("OK\x1b[0m").toString("base64"), completed: false }
    assert.equal((await store.invoke("append_terminal_delta", two)).error, null)
    assert.equal((await store.invoke("append_terminal_delta", finish)).error, null)
    assert.equal((await store.invoke("append_terminal_delta", finish)).value.duplicate, true)
    assert.deepEqual(await readTerminalStream(directory, base.file, "term-a", 1), {
      ansiBase64: Buffer.from("\x1b[31mOK\x1b[0m").toString("base64"), completed: true,
    })
    assert.equal((await store.invoke("append_terminal_delta", { ...two, cursor: 4 })).error.type, "state_error")
    const bad = await store.invoke("append_terminal_delta", { ...two, command_id: 0 })
    assert.equal(bad.error.type, "validation_error")
    assert.equal((await readAllEvents(directory, base.file)).length, 0, "PTY must not enter model history")
    assert.deepEqual(await readTerminalStream(directory, "another-conversation.db", "term-a", 1), { ansiBase64: "", completed: false })
  } finally { await rm(directory, { recursive: true, force: true }) }
})
