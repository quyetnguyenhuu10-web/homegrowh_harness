// Composition stress coverage moved from Host: paging, transcript and viewport are application-owned.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createTranscript, textRowId } from "../src/backend/transcript.js"
import { createTokenDeltaParser } from "@hh/parse-token"
import { createConversationTimeline, createTextTranscript, createTimelineWindow } from "@hh/conversation-timeline"
import { createIndexedHistoryPaging, MAX_RENDER_ROWS, PAGE_SIZE } from "../src/backend/paging.js"
import { createDesktopUiState as createUiState } from "../../package/chat-workspace/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"
const createDesktopUiState = () => createUiState({ error, isRenderItem })
import type { SessionEvent } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { ChatRenderItem } from "@hh/desktop-protocol/types"

const composition = createRequire(new URL("../../package/chat-workspace/package.json", import.meta.url))
const tokens: unknown = JSON.parse(readFileSync(composition.resolve("@hh/parse-token/token.json"), "utf8"))
const profile = { vendor: "openai", endpoint: "responses" }
const owner = "stress-conversation", run = "send-42", stream = "provider-42"
const liveId = textRowId(owner, run, stream, "content")
const liveContent = (rows: readonly ChatRenderItem[]) => {
  const item = rows.find(row => row.id === liveId)
  return item?.type === "reply" ? item.content : undefined
}

function createScenario(historyCount: number) {
  const history: ChatRenderItem[] = Array.from({ length: historyCount }, (_, index) => ({
    id: `history-${index}`, type: "user", content: `historical message ${index}`,
  }))
  const transcript = createTranscript({
    parser: createTokenDeltaParser(tokens),
    accumulator: createTextTranscript({ rowId: input => textRowId(input.conversationId, input.sendId, input.streamId, input.channel) }),
    error, object: (value): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value),
  })
  const timeline = createConversationTimeline<ChatRenderItem>()
  const ui = createDesktopUiState()
  let viewId = "view-1", current = ui.open(owner, viewId)
  let lastDirection = "latest"
  let reads = 0, sequence = 0, rendered = 0, suppressed = 0
  const read = async (direction: "latest" | "older" | "newer", anchor?: string) => {
    reads++
    lastDirection = direction
    const position = anchor === undefined ? history.length : Number(anchor.slice("history-".length))
    if (anchor !== undefined && (!anchor.startsWith("history-") || !Number.isSafeInteger(position)
      || position < 0 || position >= history.length)) throw Error(`Invalid indexed cursor: ${anchor}`)
    const start = direction === "latest" ? Math.max(0, history.length - PAGE_SIZE)
      : direction === "older" ? Math.max(0, position - PAGE_SIZE) : position + 1
    const end = direction === "latest" ? history.length
      : direction === "older" ? position : Math.min(history.length, position + 1 + PAGE_SIZE)
    const rows = history.slice(start, end)
    timeline.restoreRows(rows, direction, rows.map(row => BigInt(Number(row.id!.slice("history-".length)))))
    return { rows, has_older: start > 0, has_newer: end < history.length }
  }
  let pager = createIndexedHistoryPaging(read, () => timeline.rows(), () => false, createTimelineWindow)
  const send = (change: Awaited<ReturnType<typeof pager.open>>) => {
    ui.receive({ type: "render", conversationId: owner, viewId, change })
    const displayed = current.buffer.snapshot()
    if (displayed.length > MAX_RENDER_ROWS) throw Error("Render window exceeded 240")
    if (new Set(displayed.map(row => row.id)).size !== displayed.length) throw Error("Duplicate row in render window")
  }
  const push = (value: string) => {
    const event: SessionEvent = { kind: "event", source: "provider", type: "data", level: 2,
      timestamp_ms: 1760000000000, sequence,
      references: [{ type: "stream_id", value: stream }, { type: "desktop_run_id", value: run }],
      data: { phase: "request", delta_sequence: sequence,
        raw: JSON.stringify({ type: "response.output_text.delta", delta: value, output_index: 0 }) } }
    sequence++
    for (const row of transcript.consume(owner, run, event, profile)) {
      timeline.remember(row)
      // Same gating as the application viewport: keep accumulating in transcript even when
      // the window is paging older rows and cannot accept this row.
      if (!pager.ids().includes(row.id ?? "") && !pager.atTail()) { suppressed++; continue }
      pager.live(row)
      rendered++
      send({ type: "append", items: [row] })
    }
  }
  return {
    get rendered() { return rendered },
    get suppressed() { return suppressed },
    get reads() { return reads },
    get lastDirection() { return lastDirection },
    get pager() { return pager },
    get transcript() { return transcript },
    get buffer() { return current.buffer },
    push,
    async open() { send(await pager.open()) },
    async page(direction: "older" | "newer", requestId: number) {
      send(await pager.page({ type: "page", direction, requestId }))
    },
    async reopen() {
      viewId = `view-${sequence + 2}`
      current = ui.open(owner, viewId)
      pager = createIndexedHistoryPaging(read, () => timeline.rows(), () => false, createTimelineWindow)
      send(await pager.open())
    },
  }
}

test("STRESS: 20,000 historical rows, 4,000 live deltas, 500 indexed pages, reopen while streaming", async () => {
  const scenario = createScenario(20_000)
  await scenario.open()
  let expected = ""
  let requestId = 0
  const pulse = (index: number) => {
    const value = `fragment-${index}|🚀`
    expected += value
    scenario.push(value)
    const retained = scenario.transcript.rows().find(row => row.id === liveId)
    expect(retained?.content).toBe(expected)
    expect(scenario.buffer.snapshot().length).toBeLessThanOrEqual(MAX_RENDER_ROWS)
  }
  for (let i = 0; i < 4_000; i++) {
    pulse(i)
    if (i % 8 === 0 && requestId < 600) {
      const direction = Math.floor(i / 8) % 4 === 3 ? "newer" : "older"
      await scenario.page(direction, ++requestId)
    }
    if (i === 2_000) {
      await scenario.reopen()
      const inUi = scenario.buffer.snapshot().filter(row => row.id === liveId)
      expect(inUi).toHaveLength(1)
      expect(inUi[0]).toMatchObject({ content: expected })
    }
  }
  expect(scenario.reads).toBeGreaterThan(400)
  expect(scenario.suppressed).toBeGreaterThan(0)
  expect(scenario.transcript.rows().find(row => row.id === liveId)?.content).toBe(expected)
  await scenario.reopen()
  expect(scenario.buffer.snapshot().filter(row => row.id === liveId)).toHaveLength(1)
  expect(liveContent(scenario.buffer.snapshot())).toBe(expected)
}, 120_000) // Real 20k-row/4k-delta stress run, not the 5s unit-test budget.

test("REGRESSION PROBE: quiet live row returns when paging back to the newest page", async () => {
  const scenario = createScenario(500)
  await scenario.open()
  scenario.push("this is still streaming but currently quiet")
  await scenario.page("older", 1)
  expect(scenario.transcript.rows().find(row => row.id === liveId)?.content).toContain("still streaming")
  expect(scenario.buffer.snapshot().some(row => row.id === liveId)).toBe(false)
  for (let id = 2; id <= 8 && !scenario.pager.atTail(); id++) await scenario.page("newer", id)
  expect(scenario.pager.atTail()).toBe(true)
  // No new token and no new Send: returning to the tail should recover
  // the current row from the already existing Host transcript.
  expect(liveContent(scenario.buffer.snapshot())).toBe("this is still streaming but currently quiet")
})

test("Returning to the tail resumes UI updates on the next token without losing Host RAM", async () => {
  const scenario = createScenario(500)
  await scenario.open()
  scenario.push("before ")
  await scenario.page("older", 1)
  scenario.push("while scrolled away ")
  expect(scenario.transcript.rows().find(row => row.id === liveId)?.content)
    .toBe("before while scrolled away ")
  for (let id = 2; id <= 8 && !scenario.pager.atTail(); id++) await scenario.page("newer", id)
  expect(scenario.pager.atTail()).toBe(true)
  scenario.push("after return")
  const active = scenario.buffer.snapshot().filter(row => row.id === liveId)
  expect(active).toHaveLength(1)
  expect(liveContent(active)).toBe("before while scrolled away after return")
  expect(scenario.transcript.rows().find(row => row.id === liveId)?.content).toBe(liveContent(active))
})

test("Returning to tail prefers live RAM over an older DB snapshot with the same row ID", async () => {
  const history: ChatRenderItem[] = Array.from({ length: 500 }, (_, index) => ({
    id: `row-${index}`, type: "user", content: `historical ${index}`,
  }))
  history.push({ id: liveId, type: "reply", content: "older DB snapshot" })
  const live: ChatRenderItem = { id: liveId, type: "reply", content: "newest RAM snapshot" }
  const timeline = createConversationTimeline<ChatRenderItem>()
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    const position = anchor === undefined ? history.length : history.findIndex(row => row.id === anchor)
    if (position < 0) throw Error("Invalid anchor")
    const start = direction === "latest" ? Math.max(0, history.length - PAGE_SIZE)
      : direction === "older" ? Math.max(0, position - PAGE_SIZE) : position + 1
    const end = direction === "latest" ? history.length : direction === "older"
      ? position : Math.min(history.length, position + 1 + PAGE_SIZE)
    const rows = history.slice(start, end)
    timeline.restoreRows(rows, direction)
    timeline.remember(live)
    return { rows, has_older: start > 0, has_newer: end < history.length }
  }, () => timeline.rows(), () => false, createTimelineWindow)
  const ui = createDesktopUiState(), buffer = ui.open(owner, "cached-row").buffer
  const apply = (change: Awaited<ReturnType<typeof paging.open>>) => {
    ui.receive({ type: "render", conversationId: owner, viewId: "cached-row", change })
  }
  apply(await paging.open())
  expect(liveContent(buffer.snapshot())).toBe("newest RAM snapshot")
  apply(await paging.page({ type: "page", direction: "older", requestId: 1 }))
  apply(await paging.page({ type: "page", direction: "older", requestId: 2 }))
  expect(liveContent(buffer.snapshot())).toBeUndefined()
  for (let i = 3; i <= 9 && !paging.atTail(); i++) {
    apply(await paging.page({ type: "page", direction: "newer", requestId: i }))
  }
  expect(paging.atTail()).toBe(true)
  expect(buffer.snapshot().filter(row => row.id === liveId)).toHaveLength(1)
  expect(liveContent(buffer.snapshot())).toBe("newest RAM snapshot")
})
