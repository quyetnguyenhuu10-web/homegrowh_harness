import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"
import { readHistoryPageSse } from "../../package/chat-workspace/src/ui/page_stream.ts"

const { openChatWorkspaceServer } = createWorkspaceServerOwner({
  createServer,
  isRequest: request => request?.method === "page",
  normalize_error: cause => ({ source: "test", operation: "page", type: "system_error",
    message: String(cause), data: [], causes: [] }),
})

test("Root splits a large requested page into SSE frames under 1 MiB and Workspace reconstructs exactly once", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-page-sse-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, "assets"))
  await writeFile(join(directory, "assets", "index.html"), "ok")
  // Multibyte content can be split across binary frame boundaries without
  // splitting a JSON character or skipping/repeating a render mutation.
  const original = { type: "batch", direction: "older", response: {
    requestId: 17, hasMore: true, hasOlder: true, hasNewer: true,
  }, mutations: [{ type: "append", rows: [
    { id: "row-1", text: "Xin chào 🪴".repeat(140_000) },
    { id: "row-2", text: "最後の行" },
  ] }] }
  const owner = await openChatWorkspaceServer(join(directory, "assets"),
    async request => { assert.equal(request.method, "page"); return original })
  t.after(() => owner.close())
  const base = owner.url.slice(0, -"index.html".length)
  const request = { request: { method: "page", conversationId: "c", viewId: "v",
    page: { type: "page", direction: "older", requestId: 17 } } }

  const response = await fetch(base + "api", { method: "POST", headers: {
    "content-type": "application/json", accept: "text/event-stream, application/json",
  }, body: JSON.stringify(request) })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /text\/event-stream/)
  const copy = response.clone()
  const decoded = await readHistoryPageSse(response)
  assert.deepEqual(JSON.parse(decoded), { value: original, error: null })
  const raw = await copy.text()
  const frames = raw.split("\n\n").filter(Boolean)
  assert.ok(frames.length > 2, "oversized page must cross multiple frames")
  for (const frame of frames)
    assert.ok(Buffer.byteLength(frame + "\n\n") <= 1024 * 1024,
      "every entire SSE frame, including metadata, must fit the 1 MiB bound")
  assert.match(frames.at(-1), /^event: page-end\nid: \d+\ndata: \d+:\d+$/)

  // Old HTTP clients retain their exact original Result JSON representation.
  const legacy = await fetch(base + "api", { method: "POST", headers: {
    "content-type": "application/json",
  }, body: JSON.stringify(request) })
  assert.match(legacy.headers.get("content-type"), /application\/json/)
  assert.deepEqual(await legacy.json(), { value: original, error: null })
})

test("Workspace refuses an incomplete, repeated, or oversized history page SSE frame", async () => {
  const complete = "event: page-part\nid: 0\ndata: e30=\n\nevent: page-end\nid: 1\ndata: 1:2\n\n"
  assert.equal(await readHistoryPageSse(new Response(complete)), "{}")
  await assert.rejects(readHistoryPageSse(new Response(complete.slice(0, complete.indexOf("event: page-end")))),
    /ended before completion/)
  await assert.rejects(readHistoryPageSse(new Response(complete.replace("id: 1", "id: 0"))),
    /sequence/)
  await assert.rejects(readHistoryPageSse(new Response(complete.replace("data: 1:2", "data: 1:3"))),
    /Incomplete/)
  await assert.rejects(readHistoryPageSse(new Response(
    `event: page-part\nid: 0\ndata: ${"A".repeat(1024 * 1024)}\n\n`)),
    /exceeds 1 MiB/)
})
