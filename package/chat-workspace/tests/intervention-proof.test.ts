import { expect, test } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLibraryRegistry } from "../src/library_registry.public.js"
import { createSessionRowRam } from "../src/backend/session_row_ram.js"
import { createToolEventDispatcher } from "../internal/event_dispatcher/dist/dispatcher.public.js"
import { createInterventionQueue } from "../src/backend/intervention_queue.js"
import { commitInterventionProof } from "../src/backend/intervention_proof.js"
import type { ChatRenderItem } from "../src/protocol.public.js"

const proof = { conversationId: "convA", sendId: "send-1", inputId: "draft-1", turnId: 2n }
const expected = { conversationId: "convA", sendId: "send-1", modelId: "model-A", provider: "openai" }
const message = { type: "send" as const, id: "draft-1", conversationId: "convA",
  text: "The new user input", items: { model_id: "model-A", access: "none" } }
const userRow: ChatRenderItem = { id: "draft-1", type: "user", inputId: "draft-1", content: "The new user input" }

test("native proof commits user bubble in the existing 4-thread RAM timeline; DB independently follows the SAME Session event lane", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-intervention-ram-"))
  const registry = createLibraryRegistry()
  const database = await registry.resolve("database.events")
  if (database.error !== null) throw database.error
  const location = { directory, file: "conversation.db" }
  const rows = createSessionRowRam()
  const toolDocument = JSON.parse(await readFile(new URL("../lib/tool_status/tool_status.json", import.meta.url), "utf8"))
  const dispatcher = createToolEventDispatcher({ document: toolDocument, database: database.value,
    locateConversation: () => location, autoDispatch: false })
  const nativeSessionBuffer = dispatcher.sessionBuffer("convA", "send-1")
  const queue = createInterventionQueue(() => {})
  let now = 100n
  try {
    expect(rows.workerCount).toBe(4)
    await rows.begin("convA", "send-1")
    const initial: ChatRenderItem = { id: "initial", type: "user", inputId: "initial", content: "Original" }
    await rows.remember("convA", initial)
    queue.add(message, "convA", "send-1")
    queue.beginConfirm("convA", "draft-1", "send-1")

    // Native's enqueue ACK is not Request proof. Only the initial RAM row exists.
    expect((await rows.activeRows("convA")).map(row => row.id)).toEqual(["initial"])
    expect(queue.list("convA")[0]?.status).toBe("submitting")
    const io = {
      render: async (owner: string, row: ChatRenderItem) => { await rows.remember(owner, row) },
      follow: (event: unknown) => { nativeSessionBuffer.push(event) },
      persistenceError: (cause: unknown) => { throw cause },
      nextSequence: () => ++now,
    }
    await commitInterventionProof(queue, proof, expected, io)
    expect(rows.isActive("convA")).toBe(true)
    expect(await rows.activeRows("convA")).toEqual([
      { ...initial, activeSessionId: "send-1" }, { ...userRow, activeSessionId: "send-1" },
    ])
    expect(queue.list("convA")).toEqual([])
    expect(nativeSessionBuffer.readBatch().events).toHaveLength(1)

    // No DB query, writer ACK or commit was required for the rendered row.
    const untouched = await database.value.invoke("read_all", location)
    expect(untouched.error).toBeNull()
    expect(untouched.value).toEqual([])

    // Model output arrives AFTER the intervention into the SAME row RAM owner.
    await rows.remember("convA", { id: "model-row", type: "reply", content: "Assistant response" })
    expect((await rows.rows("convA")).map(row => row.id)).toEqual(["initial", "draft-1", "model-row"])

    // An explicit follower pump eventually saves to DB independently.
    await dispatcher.flush("convA")
    const stored = await database.value.invoke("read_all", location)
    expect(stored.error).toBeNull()
    if (stored.error !== null || !Array.isArray(stored.value)) throw Error("Missing stored events")
    expect(stored.value).toHaveLength(1)
    expect(stored.value[0]).toMatchObject({ source: "host_desktop", type: "user_message",
      data: { content: "The new user input", input_id: "draft-1", model_id: "model-A",
        provider: "openai", native_turn_id: "2" } })
    await commitInterventionProof(queue, proof, expected, io)
    expect(nativeSessionBuffer.readBatch().events).toHaveLength(0)
    expect((await database.value.invoke("read_all", location)).value).toHaveLength(1)
    expect((await rows.rows("convA")).map(row => row.id)).toEqual(["initial", "draft-1", "model-row"])

    // Only native Session completion authorizes active RAM handoff.
    expect((await rows.handoff("convA", "send-1")).map(row => row.id))
      .toEqual(["initial", "draft-1", "model-row"])
    expect(rows.isActive("convA")).toBe(false)
  } finally {
    await dispatcher.dispose()
    await rows.dispose()
    registry.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("DB follower failure never revokes native-proven user row, RAM ownership or Session progression", async () => {
  const queue = createInterventionQueue(() => {})
  const rows = createSessionRowRam()
  const failures: unknown[] = []
  let followCalls = 0
  try {
    await rows.begin("convA", "send-1")
    queue.add(message, "convA", "send-1")
    queue.beginConfirm("convA", "draft-1", "send-1")
    const io = {
      render: (owner: string, row: ChatRenderItem) => rows.remember(owner, row).then(() => {}),
      follow: () => { followCalls++; throw { source: "database", operation: "append_delivery",
        type: "io_error", message: "Storage unavailable", data: [], causes: [] } },
      persistenceError: (cause: unknown) => { failures.push(cause) },
      nextSequence: () => 123n,
    }
    await expect(commitInterventionProof(queue, { ...proof, sendId: "incorrect" }, expected, io))
      .rejects.toMatchObject({ operation: "native_intervention", type: "protocol_error" })
    expect(await rows.activeRows("convA")).toEqual([])
    expect(followCalls).toBe(0)

    await commitInterventionProof(queue, proof, expected, io)
    expect(await rows.get("convA", "draft-1")).toEqual({ ...userRow, activeSessionId: "send-1" })
    expect(rows.isActive("convA")).toBe(true)
    expect(queue.list("convA")).toEqual([])
    expect(followCalls).toBe(1)
    expect(failures).toMatchObject([{ source: "database", operation: "append_delivery",
      type: "io_error", message: "Storage unavailable" }])
    await commitInterventionProof(queue, proof, expected, io)
    expect(followCalls).toBe(1)
    await rows.remember("convA", { id: "following-model", type: "reply", content: "Continues" })
    expect((await rows.activeRows("convA")).map(row => row.id)).toEqual(["draft-1", "following-model"])
  } finally { await rows.dispose() }
})
