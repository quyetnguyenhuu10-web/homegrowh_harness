import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { loadLatestPage, loadPage } from "@hh/conversation-history-pager"
import { createDisplayProjectionOwner } from "../../../backend/src/backend/display_projection.js"
import { createHostHistory } from "../../../backend/src/backend/host.history.support_public.js"
import { sessionDurationRowId } from "../../../backend/src/backend/transcript_identity.shared_leaf.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/desktop-event-dispatcher"
import { error, object, isRenderItem, type ChatRenderItem } from "@hh/desktop-protocol"
import type { ConversationOwner } from "../../../backend/src/backend/catalog.js"

const toolDocument: unknown = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const projection = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const raw = (n: number, at: number, source: string, type: string,
  data: Record<string, unknown>, run?: string, stream?: string) => ({
    kind: "event", sequence: BigInt(n), timestamp_ms: BigInt(at),
    source, type, level: 2, data, references: [
      ...(run ? [{ type: "desktop_run_id", value: run }] : []),
      ...(stream ? [{ type: "stream_id", value: stream }] : []),
    ],
  })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hh-legacy-host-reopen-"))
  const directory = join(root, "fixture-repo", "legacy-host")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "repo.json"), JSON.stringify({
    conversation_id: "legacy-host", database_file: "history.db", repository: { path: join(root, "fixture-repo") },
  }))
  const owner = { id: "legacy-host", directory, databaseFile: "history.db" } as ConversationOwner
  const location = { directory, file: "history.db" }
  const store = createConversationStore()
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const result = await store.invoke(name, args)
    if (result.error !== null) throw result.error
    return result.value
  }
  const pages: ChatRenderItem[][] = []
  const open = (active = false) => createHostHistory({
    dbRoot: root, repoFor: () => "fixture-repo", loadLatestPage, loadPage,
    database: store, toolDocument, payloadTypes: projection.displayPayloadTypes(toolDocument),
    display: projection, validation: { error, object, isRenderItem },
    locationFor: () => location, idsFor: () => new Set<string>(),
    isSendActive: () => active,
    sessionRows: {
      isActive: () => active,
      restoreRows: async (_owner: string, rows: readonly ChatRenderItem[]) => {
        pages.push([...rows])
      },
    },
  } as unknown as Parameters<typeof createHostHistory>[0])
  return { directory: root, owner, location, store, invoke, pages, open }
}

test("cold open and cold reopen rebuild legacy durations from DB and persist rating", async () => {
  const f = await fixture()
  try {
    const start = 1795200000000
    await f.invoke("append_batch", { ...f.location, events: [
      raw(1, start, "client", "user_message",
        { input_id: "legacy-a", content: "old prompt", model_id: "example", provider: "openai" }),
      raw(2, start + 15000, "provider", "content_snapshot",
        { phase: "request", content: "finished answer" }, undefined, "stream-a"),
      raw(3, start + 16500, "sessions_v2", "session_finished", {}, undefined),
      raw(4, start + 32000, "client", "user_message",
        { input_id: "legacy-b", content: "running prompt", model_id: "example", provider: "openai" }),
      raw(5, start + 34000, "provider", "content_snapshot",
        { phase: "request", content: "not finished" }, undefined, "stream-b"),
    ] })
    const first = await f.open().readDisplayPage(f.owner, "latest")
    const duration = first.rows.find(item => item.type === "session_duration")
    expect(duration).toEqual(expect.objectContaining({
      id: sessionDurationRowId("legacy-host", "legacy-a"),
      type: "session_duration", sendId: "legacy-a", finalized: true,
      sendStartedAtMs: start, sessionEndedAtMs: start + 16500,
    }))
    expect(first.rows.some(item => item.type === "session_duration" && item.sendId === "legacy-b")).toBe(false)
    await f.invoke("set_send_feedback", { ...f.location, send_id: "legacy-a", feedback: "like" })
    const second = await f.open().readDisplayPage(f.owner, "latest")
    expect(second.rows.find(row => row.type === "session_duration")).toMatchObject({
      finalized: true, rating: "like", sendStartedAtMs: start,
    })
    const original = await f.invoke("read_send_raw_page", {
      ...f.location, send_id: "legacy-a", limit: 32,
    }) as { text: string }
    expect(original.text.split("\n").filter(Boolean).map(line => JSON.parse(line).type))
      .toEqual(["user_message", "content_snapshot", "session_finished"])
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})

test("multi-page cold history restores every legacy duration without losing keyset ordering", async () => {
  const f = await fixture()
  try {
    const events = []
    for (let n = 1; n <= 100; n++) {
      const at = 1795300000000 + n * 30000
      events.push(raw(n * 3 - 2, at, "client", "user_message", {
        input_id: "old-" + n, content: "question " + n,
        model_id: "example", provider: "openai",
      }))
      events.push(raw(n * 3 - 1, at + 11000, "provider", "content_snapshot",
        { phase: "request", content: "answer " + n }, undefined, "stream-" + n))
      events.push(raw(n * 3, at + 13000, "sessions_v2", "session_finished", {}))
    }
    await f.invoke("append_batch", { ...f.location, events })
    const opened = f.open()
    const initial = await opened.readDisplayPage(f.owner, "latest")
    const seen = new Set<string>()
    let page = initial
    for (let iteration = 0; iteration < 20; iteration++) {
      for (const item of page.rows) if (item.type === "session_duration") {
        expect(item.finalized).toBe(true)
        seen.add(item.sendId)
      }
      if (!page.has_older) break
      const anchor = page.rows[0]
      expect(typeof anchor?.id).toBe("string")
      page = await opened.readDisplayPage(f.owner, "older", anchor!.id)
      if (iteration === 19) throw Error("Legacy pagination failed to reach oldest row")
    }
    expect(seen.size).toBe(100)
    const latestDuration = initial.rows.find(item => item.type === "session_duration" && item.sendId === "old-100")
    expect(latestDuration).toMatchObject({
      finalized: true, sendStartedAtMs: 1795300000000 + 100 * 30000,
    })
    const all = await f.invoke("read_send_states", {
      ...f.location, send_ids: Array.from({ length: 100 }, (_, index) => "old-" + (index + 1)),
    }) as Record<string, { sealed: boolean }>
    expect(Object.values(all).every(state => state.sealed)).toBe(true)
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})

test("loop-id-only history without native EOF is finalized on cold reopen, never while active", async () => {
  const f = await fixture()
  try {
    const start = 1796000000000
    await f.invoke("append_batch", { ...f.location, events: [
      raw(1, start, "client", "user_message",
        { input_id: "A", content: "first", model_id: "example", provider: "openai" }),
      raw(2, start + 15000, "provider", "content_snapshot",
        { phase: "request", content: "A answer" }, undefined, "stream-a"),
      raw(3, start + 16000, "sessions_v2", "model_response_started",
        { loop_id: "loop-A", attempt: 1 }, "A"),
      raw(4, start + 18000, "provider", "reasoning_snapshot",
        { phase: "request", reasoning: "A final" }, undefined, "stream-a"),
      raw(5, start + 25000, "client", "user_message",
        { input_id: "B", content: "second", model_id: "example", provider: "openai" }),
      raw(6, start + 28000, "sessions_v2", "user_message_applied",
        { input_id: "B", loop_id: "loop-B" }),
      raw(7, start + 34000, "sessions_v2", "model_response_started",
        { loop_id: "loop-B", attempt: 1 }),
      raw(8, start + 39000, "sessions_v2", "model_response_started",
        { loop_id: "loop-A", attempt: 2 }),
    ] })
    const active = await f.open(true).readDisplayPage(f.owner, "latest")
    expect(active.rows.some(item => item.type === "session_duration")).toBe(false)
    const before = await f.invoke("read_send_states", {
      ...f.location, send_ids: ["A", "B"],
    }) as Record<string, { sealed: boolean }>
    expect(before.A.sealed).toBe(false)
    expect(before.B.sealed).toBe(false)
    const restored = await f.open().readDisplayPage(f.owner, "latest")
    expect(restored.rows.filter(item => item.type === "session_duration")
      .map(item => [item.sendId, item.sessionEndedAtMs, item.finalized])).toEqual([
      ["A", start + 39000, true], ["B", start + 34000, true],
    ])
    const reopened = await f.open().readDisplayPage(f.owner, "latest")
    expect(reopened.rows.filter(item => item.type === "session_duration")).toHaveLength(2)
    const after = await f.invoke("read_send_states", {
      ...f.location, send_ids: ["A", "B"],
    }) as Record<string, { sealed: boolean }>
    expect(after.A.sealed).toBe(true)
    expect(after.B.sealed).toBe(true)
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})
