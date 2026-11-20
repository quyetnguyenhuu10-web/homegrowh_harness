import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { createPrimaryProjection } from "../../../package/chat-workspace/src/ui/primary_projection.js"
import { hasCommittedIsolatedSurface } from "../../../package/chat-workspace/src/ui/surface_ready.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import type { ChatRenderItem, DesktopResync } from "@hh/desktop-protocol"

const owner = "primary", viewId = "primary:view"
const answer = (value: number): ChatRenderItem => ({
  type: "reply", id: "answer", content: String(value),
})
const snapshot = (value: number): DesktopResync => ({
  conversationId: owner, viewId, atTail: true, rows: [answer(value)],
  activities: [{ conversationId: owner, sendId: "send", status: "completed" }],
  status: "", conversations: [{ id: owner, title: "Primary", repositoryPath: "D:/project" }],
})

test("native primary discards row reconciliation but retains Session receipts and restores after fallback", () => {
  const full = createDesktopUiState()
  const fullView = full.open(owner, viewId)
  const headless = createDesktopUiState()
  const headlessView = headless.open(owner, viewId)
  const gate = createPrimaryProjection(true)
  let fullNotifications = 0, headlessNotifications = 0
  const stopFull = fullView.buffer.subscribe(() => { fullNotifications++ })
  const stopHeadless = headlessView.buffer.subscribe(() => { headlessNotifications++ })
  const count = 400
  const events = Array.from({ length: count }, (_, index) => ({
    type: "render" as const, conversationId: owner, viewId,
    change: index === 0 ? { type: "append" as const, items: [answer(index)] }
      : { type: "update" as const, id: "answer", item: answer(index) },
  }))
  const startedFull = performance.now()
  for (const event of events) full.receive(event)
  const elapsedFull = performance.now() - startedFull
  const startedHeadless = performance.now()
  for (const event of events) if (gate.acceptsRender()) headless.receive(event)
  const elapsedHeadless = performance.now() - startedHeadless

  expect(fullNotifications).toBeGreaterThan(0)
  expect(fullView.buffer.snapshot()).toEqual([answer(count - 1)])
  expect(headlessNotifications).toBe(0)
  expect(headlessView.buffer.snapshot()).toEqual([])
  headless.receive({ type: "activity", activity: {
    conversationId: owner, sendId: "send", status: "running",
  } })
  expect(headless.activity.isRunning(owner)).toBe(true)
  headless.receive({ type: "activity", activity: {
    conversationId: owner, sendId: "send", status: "completed",
  } })
  expect(headless.activity.isRunning(owner)).toBe(false)
  headless.receive({ type: "context_usage", conversationId: owner,
    usage: { used: 300, limit: 400 } })
  expect(headless.contextUsage.value()).toEqual({ used: 300, limit: 400 })
  gate.update(false)
  expect(gate.consumeRecovery()).toBe(true)
  expect(gate.consumeRecovery()).toBe(false)
  expect(headless.resync(snapshot(count - 1))).toBe(true)
  expect(headlessView.buffer.snapshot()).toEqual([answer(count - 1)])
  expect(headlessNotifications).toBeGreaterThan(0)
  // A fallback is not merely a one-time history snapshot: the same Host
  // view must keep accepting NEW SSE renders after a late guest is revoked.
  const live = { type: "render" as const, conversationId: owner, viewId,
    change: { type: "update" as const, id: "answer", item: answer(count) } }
  if (gate.acceptsRender()) headless.receive(live)
  expect(headlessView.buffer.snapshot()).toEqual([answer(count)])
  gate.update(true)
  expect(gate.acceptsRender()).toBe(false)
  expect(gate.consumeRecovery()).toBe(false)
  // Switching quickly to another native conversation must discard an obsolete
  // fallback demand rather than rehydrate the wrong Host view later.
  gate.update(false)
  gate.update(true)
  expect(gate.consumeRecovery()).toBe(false)
  stopFull(); stopHeadless()
  // Informational microbenchmark, no timing threshold: CI speed is variable.
  console.info(`Primary SSE projection 400 rows: legacy ${elapsedFull.toFixed(2)}ms/${fullNotifications} buffer notices, native-offloaded ${elapsedHeadless.toFixed(2)}ms/0 notices`)
})

test("child Host ready predicate requires DOM-committed chat skeleton or viewport", async () => {
  const browser = new Window()
  const root = browser.document.createElement("div")
  expect(hasCommittedIsolatedSurface(root)).toBe(false)
  browser.document.body.append(root)
  expect(hasCommittedIsolatedSurface(root)).toBe(false)
  const unrelated = browser.document.createElement("div")
  unrelated.className = "unrelated"
  root.append(unrelated)
  expect(hasCommittedIsolatedSurface(root)).toBe(false)
  const skeleton = browser.document.createElement("div")
  skeleton.className = "hh-chat-skeleton"
  root.append(skeleton)
  expect(hasCommittedIsolatedSurface(root)).toBe(true)
  skeleton.remove()
  const viewport = browser.document.createElement("div")
  viewport.className = "hh-chat-container"
  root.append(viewport)
  expect(hasCommittedIsolatedSurface(root)).toBe(true)
  root.remove()
  expect(hasCommittedIsolatedSurface(root)).toBe(false)
  await browser.happyDOM.abort()
})
