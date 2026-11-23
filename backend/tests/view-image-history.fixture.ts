import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { loadLatestPage, loadPage } from "@hh/conversation-history-pager"
import { createSessionPersistenceDispatcher } from "@hh/root-session-persistence"
import { createToolPresentationDispatcher } from "../../package/chat-workspace/internal/tool_presentation/dist/dispatcher.public.js"
import { rootSessionJournal } from "../src/backend/session_commit_journal.js"
import { createHostHistory } from "../src/backend/host.history.support_public.js"
import { createDisplayProjectionOwner } from "../src/backend/display_projection.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/root-session-persistence"
import type { ConversationOwner } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import { error, object, isRenderItem } from "@hh/desktop-protocol"
const display = createDisplayProjectionOwner({ createToolStatusParser, parseRetryEvent, toolRowId,
  error, object, isRenderItem })

import document from "../../lib/tool-status/tool_status.json"
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/qXcAAAAASUVORK5CYII="
const sources = [png, png]
const requests = [{ path: "deleted-after-call.png" }, { url: "https://unreachable.invalid/image.webp" }]
const failure = { source: "view_image", operation: "read", type: "system_error", message: "denied",
  data: [{ code: 5 }], causes: [] }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hh-image-history-"))
  const directory = join(root, "fixture-repo", "owner")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "repo.json"), JSON.stringify({
    conversation_id: "owner", repository: { path: join(root, "fixture-repo") },
  }))
  const location = { directory, file: "conversation.db" }
  const store = createConversationStore()
  const operations: string[] = []
  const database = { async invoke(name: string, input: Record<string, unknown>) {
    operations.push(name)
    return store.invoke(name, input)
  } }
  const owner: ConversationOwner = { id: "owner", directory, databaseFile: location.file,
    repositoryPath: directory, repositoryFile: "repo.json", title: "Images" }
  const dispatcher = createToolPresentationDispatcher({ document })
  const persistence = createSessionPersistenceDispatcher({ database, journal: rootSessionJournal,
    autoDispatch: false, locateConversation: () => location,
    protocolRegistryPath: process.env.HH_IMAGE_TEST_PROTOCOL })
  const history = () => createHostHistory({ database, toolDocument: document,
    dbRoot: root, repoFor: () => "fixture-repo", loadLatestPage, loadPage,
    payloadTypes: display.displayPayloadTypes(document), locationFor: () => location, display,
    idsFor: () => new Set(), sessionRows: { isActive: () => false, async restoreRows() {} },
    validation: { error, object, isRenderItem } })
  const invoke = async (name: string, input: Record<string, unknown> = {}) => {
    const reply = await store.invoke(name, { ...location,
      protocol_registry_path: process.env.HH_IMAGE_TEST_PROTOCOL, ...input })
    if (reply.error) throw reply.error
    return reply.value as any
  }
  async function deliver(ok = true) {
    const event1 = { kind: "event", sequence: 1, timestamp_ms: 100, source: "sessions_v2", level: 1,
      type: "tool_snapshot", references: [], data: { turn_id: 1, tool_index: 0, ready: true,
        tool_call: { id: "image-call", type: "function", function: { name: "view_image",
          arguments: JSON.stringify({ images: requests }) } } } }
    const event2 = { kind: "event", sequence: 2, timestamp_ms: 200, source: "sessions_v2", level: 1,
      type: "tool_result", references: [], data: { call_id: "image-call", result: {
        role: "tool", tool_call_id: "image-call", content: [
          { type: "input_text", text: JSON.stringify({ results: [{ ok, error: ok ? null : failure,
            value: ok ? { images: requests.map((request, index) => ({ ...request, index })) } : null }] }) },
          ...(ok ? sources.map(image_url => ({ type: "input_image", image_url })) : []),
        ] } } }
    // The Chat projection reads live native events independently. Root owns
    // the same canonical events' checkpoint, SQLite commit and ACK lifecycle.
    dispatcher.sessionBuffer(owner.id, "run").push(event1, event2)
    const queue = persistence.sessionBuffer(owner.id, "run")
    queue.push(event1, event2)
    await persistence.checkpointSession(owner.id, "run", { flush: false })
    await persistence.flushSession(owner.id, "run")
  }
  return { owner, dispatcher, history, invoke, deliver, operations,
    async close() { await dispatcher.dispose(); await persistence.dispose();
      await rm(root, { recursive: true, force: true }) } }
}

test("real live image delivery, durable display materialization and fresh cached reopen retain every source", async () => {
  const f = await fixture()
  try {
    await f.deliver()
    const [live] = f.dispatcher.rows(f.owner.id)
    assert.deepEqual(live.payload.images, sources.map(src => ({ src })))
    const before = await f.invoke("read_all")
    const page = await f.history().readDisplayPage(f.owner, "latest")
    assert.partialDeepStrictEqual(page.rows[0], { id: live.id, type: "tool", name: "view_image",
      payload: { requestedImages: requests, images: sources.map(src => ({ src })) },
      lifecycle: { status: "completed" } })
    const applied = f.operations.filter(name => name === "apply_display_cache_delta").length
    assert.deepEqual((await f.history().readDisplayPage(f.owner, "latest")).rows, page.rows)
    assert.equal(f.operations.filter(name => name === "apply_display_cache_delta").length, applied)
    assert.deepEqual(await f.invoke("read_all"), before)
  } finally { await f.close() }
})

test("an already-caught-up heading-only derived image cache is rebuilt from unchanged canonical parts once", async () => {
  const f = await fixture()
  try {
    await f.deliver()
    await f.history().readDisplayPage(f.owner, "latest")
    const before = await f.invoke("read_all")
    const cached = await f.invoke("read_display_cache_page", { direction: "latest", limit: 20 })
    const tool = await f.invoke("read_display_cache_tool", { run_id: "run", call_id: "image-call" })
    const version = await f.invoke("read_display_cache_version")
    // Reproduce the previous projection: ResultView was stored correctly but its
    // images were discarded while constructing row_json. No event log edits.
    delete cached.rows[0].row.payload.images
    await f.invoke("replace_display_cache", { revision: version.source_revision,
      through_position: version.cached_position, mutation_epoch: version.mutation_epoch,
      terminal_revision: version.terminal_revision, rows: cached.rows, tools: [tool] })
    f.operations.length = 0
    const restored = await f.history().readDisplayPage(f.owner, "latest")
    assert.partialDeepStrictEqual(restored.rows[0], { payload: { images: sources.map(src => ({ src })) } })
    assert.equal(f.operations.filter(name => name === "replace_display_cache").length, 1)
    f.operations.length = 0
    await f.history().readDisplayPage(f.owner, "latest")
    assert.equal(f.operations.includes("replace_display_cache"), false)
    assert.deepEqual(await f.invoke("read_all"), before)
  } finally { await f.close() }
})

test("failed images retain their original error and never cause cache rebuild loops or fabricated sources", async () => {
  const f = await fixture()
  try {
    await f.deliver(false)
    const first = await f.history().readDisplayPage(f.owner, "latest")
    assert.partialDeepStrictEqual(first.rows[0], { payload: { success: false, failureMessage: failure.message } })
    const tool = await f.invoke("read_display_cache_tool", { run_id: "run", call_id: "image-call" })
    assert.deepEqual(tool.result.error, failure)
    assert.equal(first.rows[0].type === "tool" && first.rows[0].payload.images, undefined)
    f.operations.length = 0
    assert.deepEqual((await f.history().readDisplayPage(f.owner, "latest")).rows, first.rows)
    assert.equal(f.operations.includes("replace_display_cache"), false)
  } finally { await f.close() }
})
