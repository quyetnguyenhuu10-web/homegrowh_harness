import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"
import { readFile } from "node:fs/promises"

const document = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const event = { kind: "event", sequence: 1, timestamp_ms: 100,
  source: "sessions_v2", type: "model_response_started", level: 2,
  references: [], data: { turn_id: 1 } }

test("Chat's projection-only dispatcher cannot read, write, recover, or delete Root Session journals", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-no-chat-journal-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let accesses = 0
  const dispatcher = createToolEventDispatcher({ document, projectionOnly: true,
    database: { invoke: async () => { accesses++; throw Error("Chat must not write Root DB") } },
    locateConversation: () => ({ directory, file: "conversation.db" }),
    journalDirectory: () => { accesses++; throw Error("Chat must not resolve Journal paths") },
    autoDispatch: false })
  dispatcher.sessionBuffer("owner", "send").push(event)
  await dispatcher.checkpointSession("owner", "send", { flush: false })
  await dispatcher.flushSession("owner", "send")
  await dispatcher.flush("owner")
  await dispatcher.recover("owner")
  await dispatcher.dispose()
  assert.equal(accesses, 0)
  assert.deepEqual(await readdir(directory), [])
})

test("a persistence-capable dispatcher refuses to checkpoint without its Root journal port", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-root-journal-required-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dispatcher = createToolEventDispatcher({ document,
    database: { invoke: async () => { throw Error("unexpected DB call") } },
    locateConversation: () => ({ directory, file: "conversation.db" }),
    autoDispatch: false })
  dispatcher.sessionBuffer("owner", "send").push(event)
  await assert.rejects(dispatcher.checkpointSession("owner", "send", { flush: false }),
    error => error?.source === "desktop_dispatcher"
      && /explicit database-owner port/.test(error.message))
  assert.deepEqual(await readdir(directory), [])
})
