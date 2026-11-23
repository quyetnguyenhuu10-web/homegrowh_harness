import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { test } from "node:test"

// Production uses Node 24 with bundled @hh TypeScript packages. Bundle this
// unit's actual View owner so the regression tests the production code path.
const require = createRequire(new URL("../../../host/desktop/package.json", import.meta.url))
const { build } = require("esbuild")
const entry = new URL("../scripts/chat-conversation-views.mjs", import.meta.url)
  .pathname.replace(/^\/(?=[a-z]:)/i, "")
const bundle = await build({ entryPoints: [entry], bundle: true, platform: "node",
  format: "esm", write: false })
const { createChatConversationViews } = await import("data:text/javascript;base64,"
  + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

const duration = (id, sendId) => ({ id, type: "session_duration", sendId,
  firstAiRowAtMs: 1000, sendStartedAtMs: 500, sessionEndedAtMs: 4000 })

function fixture(states) {
  const events = [], reads = []
  const initial = [duration("duration-sealed", "send-sealed"),
    duration("duration-unsealed", "send-unsealed")]
  const client = {
    readHistory: async () => ({ events: [] }),
    async readSendStates({ conversationId, sendIds }) {
      reads.push({ conversationId, sendIds })
      return states
    },
  }
  const service = {
    fileChangeRows: async () => [],
    async handle(operation) {
      if (operation === "model.open") return { model: "fixture" }
      if (operation === "conversation.select") return true
      if (operation === "navigation.snapshot") return []
      if (operation === "presentation.displayDelta") return {
        rows: initial.map(row => ({ row })),
      }
      throw Error("Unexpected Chat business operation: " + operation)
    },
  }
  const owner = createChatConversationViews({ client, service,
    notify: event => { events.push(event) } })
  return { owner, events, reads }
}

test("history hydration restores only SQLite-sealed Sends, then preserves proof across live and resync overlays", async () => {
  const { owner, events, reads } = fixture({
    "send-sealed": { sealed: true, through_position: "9", feedback: "like" },
    "send-unsealed": { sealed: false, through_position: null, feedback: null },
  })
  await owner.request({ method: "open", conversationId: "c1", viewId: "v1" })
  assert.deepEqual(reads, [{ conversationId: "c1",
    sendIds: ["send-sealed", "send-unsealed"] }])
  const opening = events.find(event => event.type === "render")
  const initial = opening.change.mutations.find(item => item.type === "append").items
  assert.equal(initial.find(row => row.sendId === "send-sealed").finalized, true)
  assert.equal(initial.find(row => row.sendId === "send-sealed").rating, "like")
  assert.notEqual(initial.find(row => row.sendId === "send-unsealed").finalized, true,
    "Native EOF alone must never unlock feedback or copying")

  // A stale live duration row used to overwrite the sealed durable snapshot.
  owner.onEvent("presentation.render", { conversationId: "c1",
    row: duration("duration-sealed", "send-sealed"), initial: false })
  const corrected = events.at(-1)
  assert.equal(corrected.change.item.finalized, true)
  assert.equal(corrected.change.item.rating, "like")

  // A newly sealed Send can arrive while the view is open, even after the
  // history query returned unsealed. The original Root receipt is required.
  owner.onEvent("send_persisted", { conversationId: "c1", sendId: "send-unsealed",
    throughPosition: "11" })
  const sync = await owner.request({ method: "resync", conversationId: "c1", viewId: "v1" })
  assert.equal(sync.rows.find(row => row.sendId === "send-unsealed").finalized, true)
  assert.equal(sync.rows.find(row => row.sendId === "send-sealed").rating, "like")
})

test("history refuses malformed Root SQLite seal metadata rather than fabricating completion", async () => {
  const { owner } = fixture({
    "send-sealed": { sealed: true, through_position: null, feedback: null },
    "send-unsealed": { sealed: false, through_position: null, feedback: null },
  })
  await assert.rejects(owner.request({ method: "open", conversationId: "c1", viewId: "v1" }),
    cause => cause?.operation === "history" && /invalid durable Send seal state/.test(cause.message))
})

test("two sequential Tool Executor renders retain the first tool and a sealed Send publishes its exact footer live", async () => {
  const outbound = []
  let sealed = false
  let fileChangeReads = 0
  const first = { id: "tool-one", type: "tool", name: "read", sendId: "send-one",
    payload: { filePath: "first.ts" }, lifecycle: { status: "running", startedAtMs: 1000 } }
  const second = { id: "tool-two", type: "tool", name: "write", sendId: "send-one",
    payload: { filePath: "second.ts" }, lifecycle: { status: "running", startedAtMs: 2000 } }
  const exact = duration("session-duration:send-one", "send-one")
  const client = {
    readHistory: async () => ({ events: [] }),
    readSendStates: async () => ({ "send-one": {
      sealed: true, feedback: null, through_position: "9",
    } }),
  }
  const service = {
    fileChangeRows: async () => {
      fileChangeReads++
      if (sealed) return new Promise(() => {}) // Independent journal is stuck.
      return []
    },
    async handle(operation) {
      if (operation === "model.open") return { model: "fixture" }
      if (operation === "conversation.select") return true
      if (operation === "navigation.snapshot") return []
      if (operation === "presentation.displayDelta") return { rows: sealed ? [{ row: exact }] : [] }
      throw Error("Unexpected Chat business operation: " + operation)
    },
  }
  const owner = createChatConversationViews({ client, service,
    notify: event => outbound.push(event) })
  await owner.request({ method: "open", conversationId: "c1", viewId: "v1" })
  owner.onEvent("presentation.render", { conversationId: "c1", sendId: "send-one",
    row: first, initial: true })
  owner.onEvent("presentation.render", { conversationId: "c1", sendId: "send-one",
    row: second, initial: true })
  const completedFirst = { ...first,
    lifecycle: { status: "completed", startedAtMs: 1000, finishedAtMs: 3200 } }
  owner.onEvent("presentation.render", { conversationId: "c1", sendId: "send-one",
    row: completedFirst, initial: false })
  const changes = outbound.filter(event => event.type === "render").map(event => event.change)
  assert.deepEqual(changes.slice(1).map(change => change.type), ["append", "append", "update"])
  assert.equal(changes[3].id, "tool-one")
  const beforeSeal = await owner.request({ method: "resync", conversationId: "c1", viewId: "v1" })
  assert.deepEqual(beforeSeal.rows.map(row => row.id), ["tool-one", "tool-two"])
  assert.equal(beforeSeal.rows[0].lifecycle.status, "completed")

  // No close/reopen: when Root commits the Send seal Chat must restore the
  // DB-authored session_duration and expose the footer/actions immediately.
  sealed = true
  owner.onEvent("send_persisted", { conversationId: "c1", sendId: "send-one",
    throughPosition: "9" })
  let found
  for (let i = 0; i < 100 && !found; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    found = outbound.find(event => event.type === "render"
      && event.change.item?.id === exact.id
      || event.type === "render" && event.change.items?.some(row => row.id === exact.id))
  }
  assert.ok(found, "Root SQLite seal must yield a live duration row without navigation")
  const afterSeal = await owner.request({ method: "resync", conversationId: "c1", viewId: "v1" })
  assert.deepEqual(afterSeal.rows.map(row => row.id), ["tool-one", "tool-two", exact.id])
  assert.equal(afterSeal.rows[2].finalized, true)
  assert.equal(fileChangeReads, 1,
    "A stuck file-change journal must not prevent live SQLite seal footer recovery")
})

test("original live lifecycle: user, tool A, tool B, nonfinalized native EOF, then SAME finalized footer on SQLite seal", async () => {
  const outbound = []
  let historyReads = 0
  const client = {
    readHistory: async () => { historyReads++; return { events: [] } },
    readSendStates: async () => ({}),
  }
  const service = {
    fileChangeRows: async () => [],
    async handle(operation) {
      if (operation === "model.open") return { model: "fixture" }
      if (operation === "conversation.select") return true
      if (operation === "navigation.snapshot") return []
      if (operation === "presentation.displayDelta") return { rows: [] }
      throw Error("Unexpected Chat operation: " + operation)
    },
  }
  const owner = createChatConversationViews({ client, service,
    notify: event => outbound.push(event) })
  await owner.request({ method: "open", conversationId: "c1", viewId: "v1" })
  const push = row => owner.onEvent("presentation.render", {
    conversationId: "c1", sendId: "s1", row, initial: true,
  })
  push({ type: "user", id: "s1", inputId: "s1", content: "User prompt", timestampMs: 500 })
  push({ type: "tool", id: "t1", sendId: "s1", name: "read", payload: {},
    lifecycle: { status: "running", startedAtMs: 1000 } })
  push({ type: "tool", id: "t2", sendId: "s1", name: "write", payload: {},
    lifecycle: { status: "running", startedAtMs: 1800 } })
  const exact = duration('session-duration:["c1","s1"]', "s1")
  push(exact)
  const beforeSeal = await owner.request({ method: "resync", conversationId: "c1", viewId: "v1" })
  assert.deepEqual(beforeSeal.rows.map(row => row.id), ["s1", "t1", "t2", exact.id],
    "User order and both tool rows remain stable through Native EOF")
  assert.notEqual(beforeSeal.rows[3].finalized, true,
    "Native EOF must expose the distinct visible finalizing phase")
  const beforeSealEvents = outbound.filter(event => event.type === "render").length
  owner.onEvent("send_persisted", { conversationId: "c1", sendId: "s1", throughPosition: "17" })
  const changes = outbound.filter(event => event.type === "render").slice(beforeSealEvents)
  assert.deepEqual(changes.map(event => event.change.type), ["update"],
    "The durable commit updates the existing footer instead of inserting a new one")
  assert.equal(changes[0].change.id, exact.id)
  assert.equal(changes[0].change.item.finalized, true)
  assert.equal(historyReads, 1,
    "The live Native EOF row requires no SQLite history reconstruction at seal")
  const afterSeal = await owner.request({ method: "resync", conversationId: "c1", viewId: "v1" })
  assert.deepEqual(afterSeal.rows.map(row => row.id), ["s1", "t1", "t2", exact.id])
  assert.equal(afterSeal.rows[3].finalized, true)
})
