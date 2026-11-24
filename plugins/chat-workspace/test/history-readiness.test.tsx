import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { createHistoryReadiness } from "../../../package/chat-client/src/history.public.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"
import { ChatContainer } from "./support/composed_chat_container.js"
import type { ChatRenderBufferChange } from "../../../package/chat-workspace/src/protocol.public.js"

const initial = (items: { type: "reply"; id: string; content: string }[]): ChatRenderBufferChange =>
  ({ type: "batch", mutations: [{ type: "clear" }, { type: "append", items }] })

test("late SSE history cannot create a transient new-chat frame after HTTP open finishes", () => {
  const ui = createDesktopUiState({ error, isRenderItem })
  const ready = createHistoryReadiness()
  const view = ui.open("long-history", "view-a")
  ready.begin(view.viewId)
  const render = () => renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} conversationId={view.owner}
    renderBuffer={view.buffer} transcriptLoading={ready.waitingFor(view.viewId)}
    inputBuffer={{ push() {} }}/>)

  // The backend HTTP open response has completed, but no SSE history yet.
  expect(render()).toContain('class="hh-transcript-spinner"')
  expect(render()).not.toContain('class="empty-chat"')
  // Tool streaming or a stale response must not claim the initial page exists.
  expect(ready.acceptRender(view.viewId, { type: "append", items: [] })).toBe(false)
  expect(ready.acceptRender(view.viewId, { ...initial([]), response: { requestId: 9, hasMore: false } } as ChatRenderBufferChange)).toBe(false)
  expect(ready.acceptRender(view.viewId, { ...initial([]), response: { requestId: 0, hasMore: false, rejected: true } } as ChatRenderBufferChange)).toBe(false)
  expect(ready.acceptRender("old-view", initial([]))).toBe(false)
  expect(render()).not.toContain('class="empty-chat"')

  const change = initial([{ id: "historic", type: "reply", content: "Lịch sử đã tải" }])
  ui.receive({ type: "render", conversationId: view.owner, viewId: view.viewId, change })
  expect(ready.acceptRender(view.viewId, change)).toBe(true)
  expect(render()).toContain("Lịch sử đã tải")
  expect(render()).not.toContain('class="empty-chat"')
  expect(render()).not.toContain('class="hh-transcript-spinner"')
})

test("genuinely empty conversations unlock only after their authoritative empty history", () => {
  const ready = createHistoryReadiness()
  const ui = createDesktopUiState({ error, isRenderItem })
  const empty = ui.open("new-conversation", "empty-view")
  ready.begin(empty.viewId)
  expect(ready.waitingFor(empty.viewId)).toBe(true)
  expect(ready.acceptRender(empty.viewId, initial([]))).toBe(true)
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={empty.buffer}
    inputBuffer={{ push() {} }} transcriptLoading={ready.waitingFor(empty.viewId)}/>)
  expect(html).toContain('class="empty-chat"')
})

test("HISTORY-001 empty projected range with an older durable edge is not a new conversation", () => {
  const ui = createDesktopUiState({ error, isRenderItem })
  const view = ui.open("history-with-hidden-events", "range-view")
  const change: ChatRenderBufferChange = {
    ...initial([]), response: { requestId: 0, hasMore: true, hasOlder: true, hasNewer: false },
  } as ChatRenderBufferChange
  ui.receive({ type: "render", conversationId: view.owner, viewId: view.viewId, change })
  expect(view.buffer.snapshot()).toHaveLength(0)
  expect(view.buffer.historyEdges()).toEqual({ hasOlder: true, hasNewer: false })
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore}
    renderBuffer={view.buffer} transcriptLoading={false} requestBuffer={{push() {}}}
    inputBuffer={{push() {}}}/>)
  expect(html).toMatch(/Tải lịch sử cũ hơn|Load older history/)
  expect(html).not.toMatch(/Bắt đầu cuộc trò chuyện mới|Start a new conversation/)
})

test("HISTORY-001 resync recovers edge proof after missed initial SSE", () => {
  const ui = createDesktopUiState({ error, isRenderItem })
  const view = ui.open("history", "view")
  expect(ui.resync({ conversationId: view.owner, viewId: view.viewId, atTail: true,
    rows: [], activities: [], hasOlder: true, hasNewer: false })).toBe(true)
  expect(view.buffer.historyEdges()).toEqual({ hasOlder: true, hasNewer: false })
})

test("fallback resync releases only the current view; an older view cannot release a new one", () => {
  const ready = createHistoryReadiness()
  ready.begin("slow-view")
  ready.begin("latest-view")
  expect(ready.acceptResync("slow-view")).toBe(false)
  expect(ready.waitingFor("latest-view")).toBe(true)
  expect(ready.acceptRender("slow-view", initial([]))).toBe(false)
  expect(ready.acceptResync("latest-view")).toBe(true)
  expect(ready.waitingFor("latest-view")).toBe(false)
  ready.begin("another-view")
  ready.reset()
  expect(ready.waitingFor("another-view")).toBe(false)
})

test("desktop loading lifecycle is gated by applied history, not the HTTP open promise", () => {
  const runtime = readFileSync(new URL(
    "../../../package/chat-workspace/src/ui/runtime.public.tsx", import.meta.url), "utf8")
  expect(runtime).toContain("historyReadiness.acceptRender(event.viewId, event.change)")
  expect(runtime).toContain("historyReadiness.acceptResync(snapshot.viewId)")
  expect(runtime).toContain("if (historyReadiness.waitingFor(next.viewId)) resyncCurrent.current()")
  expect(runtime).not.toContain("historyReady: true } : current)")
})
