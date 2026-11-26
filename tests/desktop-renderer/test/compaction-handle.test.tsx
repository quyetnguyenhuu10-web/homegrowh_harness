import * as selection from "../../../package/composer-selection-core/src/selection.public.js"
import * as search from "../../../package/composer-selection-core/src/search.public.js"
import { createChatRenderBuffer as createBuffer } from "../../../package/chat-presentation-core/src/buffers.public.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js"
import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createCompactionHandle } from "../../../package/chat-ui-react/src/presentation/chat_container/compaction_handle.js"

// Use the same source SDK implementations as the desktop renderer build.
// Do not load an older copied npm file dependency through the workspace facade.
const selectionCore = { ...selection, ...search,
  validateComposerItems: (items: Parameters<typeof selection.validateComposerItems>[0]) =>
    selection.validateComposerItems(items, { allowEmptyModels: true }) }
const createChatRenderBuffer = (rows: readonly ChatRenderItem[] = []) => createBuffer<ChatRenderItem>(rows)

test("compaction handle updates one existing UI row without appending a second one", () => {
  const buffer = createChatRenderBuffer([{ id: "user-1", type: "user", content: "start" }])
  const changes: string[] = []
  const unsubscribe = buffer.subscribe((event) => changes.push(event.type))
  const handle = createCompactionHandle(buffer, "summary:request-42", 1500)
  expect(handle.id).toBe("summary:request-42")
  expect(buffer.snapshot()).toHaveLength(2)
  const running = buffer.snapshot()[1]
  expect(running).toMatchObject({ id: handle.id, type: "tool", name: "summary",
    payload: { status: "running", startedAtMs: 1500, seconds: 0 } })
  const initialHtml = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  expect(initialHtml).toContain('data-row-id="summary:request-42"')
  expect(initialHtml).toContain('data-status="running"')

  expect(handle.update({ seconds: 3 })).toBe(true)
  expect(buffer.snapshot()).toHaveLength(2)
  expect(buffer.snapshot()[1]).toMatchObject({ payload: { status: "running", seconds: 3 } })
  expect(handle.finish({ seconds: 5 })).toBe(true)
  expect(handle.update({ seconds: 8 })).toBe(false)
  expect(handle.finish()).toBe(false)
  expect(buffer.snapshot()).toHaveLength(2)
  expect(buffer.snapshot()[1]).toMatchObject({ id: handle.id, payload: { status: "completed", seconds: 5 } })
  const finishedHtml = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  expect(finishedHtml).toContain('data-row-id="summary:request-42"')
  expect(finishedHtml).toContain('data-status="finish"')
  expect(finishedHtml).not.toContain('data-status="running"')
  expect(changes).toEqual(["append", "update", "update"])
  unsubscribe()
})

test("compaction handle can attach to a running projected DB row", () => {
  const buffer = createChatRenderBuffer([{
    id: "db-row-12", type: "tool", name: "summary",
    payload: { status: "running", startedAtMs: 2000, seconds: 4 },
  }])
  const handle = createCompactionHandle(buffer, "db-row-12")
  expect(buffer.snapshot()).toHaveLength(1)
  expect(handle.finish()).toBe(true)
  expect(buffer.snapshot()).toEqual([{
    id: "db-row-12", type: "tool", name: "summary", payload: { status: "completed", seconds: 4 },
  }])
  expect(() => createCompactionHandle(buffer, "db-row-12")).toThrow("already owned")
})

test("compaction handle never revives trimmed rows, overwrites other rows or repeats a completed update", () => {
  const buffer = createChatRenderBuffer()
  const first = createCompactionHandle(buffer, "summary-1", 123)
  expect(first.finish({ seconds: 2 })).toBe(true)
  expect(first.finish()).toBe(false)
  expect(buffer.snapshot()[0]).toMatchObject({ payload: { status: "completed", seconds: 2 } })
  const second = createCompactionHandle(buffer, "summary-2", 123)
  buffer.trimEnd(1)
  expect(second.finish()).toBe(false)
  expect(buffer.snapshot()).toHaveLength(1)
  expect(() => createCompactionHandle(buffer, "summary-1")).toThrow()
  expect(() => createCompactionHandle(buffer, "")).toThrow()
  const third = createCompactionHandle(buffer, "summary-3", 123)
  expect(() => third.update({ seconds: -1 })).toThrow(RangeError)
  expect(() => third.finish({ seconds: Number.NaN })).toThrow(RangeError)
  buffer.update("summary-3", { id: "summary-3", type: "reply", content: "replacement" })
  expect(third.finish()).toBe(false)
  expect(buffer.snapshot().at(-1)).toEqual({ id: "summary-3", type: "reply", content: "replacement" })
})
