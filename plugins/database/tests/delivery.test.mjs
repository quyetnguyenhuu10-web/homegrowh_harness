import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { plugin } from "../dist/index.js"
import { readAllEvents, readTerminalStream } from "../dist/store.js"

const event = { kind: "event", sequence: 1, timestamp_ms: 2, source: "host", level: 1,
  type: "user_message", references: [], data: { content: "hello", model_id: "test" } }
test("delivery receipts prevent duplicate event persistence and reject identity reuse", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-delivery-"))
  try {
    const input = { directory, file: "conversation.db", delivery_id: "run-a:1", event }
    const first = await plugin.invoke({ api: 15, input })
    assert.equal(first.error, null)
    assert.equal((await plugin.invoke({ api: 15, input })).value.duplicate, true)
    assert.equal((await readAllEvents(directory, input.file)).length, 1)
    const conflict = await plugin.invoke({ api: 15, input: { ...input, event: { ...event, data: { content: "other", model_id: "test" } } } })
    assert.equal(conflict.error.type, "state_error")
    assert.equal((await readAllEvents(directory, input.file)).length, 1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("PTY persists before finish, retries idempotently and refuses gaps or late bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-pty-delivery-"))
  try {
    const base = { directory, file: "conversation.db", terminal_id: "term-a", command_id: 1, stream_id: "inbox-1" }
    const one = { ...base, cursor: 1, bytes_base64: Buffer.from("\x1b[31m").toString("base64"), completed: false }
    assert.equal((await plugin.invoke({ api: 16, input: one })).error, null)
    assert.equal((await readTerminalStream(directory, base.file, "term-a", 1)).completed, false)
    assert.equal((await plugin.invoke({ api: 16, input: one })).value.duplicate, true)
    const finish = { ...base, cursor: 3, bytes_base64: "", completed: true }
    assert.equal((await plugin.invoke({ api: 16, input: finish })).error.type, "state_error")
    const two = { ...base, cursor: 2, bytes_base64: Buffer.from("OK\x1b[0m").toString("base64"), completed: false }
    assert.equal((await plugin.invoke({ api: 16, input: two })).error, null)
    assert.equal((await plugin.invoke({ api: 16, input: finish })).error, null)
    assert.equal((await plugin.invoke({ api: 16, input: finish })).value.duplicate, true)
    assert.deepEqual(await readTerminalStream(directory, base.file, "term-a", 1), {
      ansiBase64: Buffer.from("\x1b[31mOK\x1b[0m").toString("base64"), completed: true,
    })
    assert.equal((await plugin.invoke({ api: 16, input: { ...two, cursor: 4 } })).error.type, "state_error")
    const bad = await plugin.invoke({ api: 16, input: { ...two, command_id: 0 } })
    assert.equal(bad.error.type, "validation_error")
    assert.equal((await readAllEvents(directory, base.file)).length, 0, "PTY must not enter model history")
    assert.deepEqual(await readTerminalStream(directory, "another-conversation.db", "term-a", 1), { ansiBase64: "", completed: false })
  } finally { await rm(directory, { recursive: true, force: true }) }
})
