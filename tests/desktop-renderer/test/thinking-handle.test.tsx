import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { createThinkingHandle } from "../../../package/chat-ui-react/src/presentation/chat_container/thinking_handle.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { getThinkingVisible, setThinkingVisible } from "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import { readFileSync } from "node:fs"

const ui = (buffer: ReturnType<typeof createChatRenderBuffer>) =>
  renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)

test("Thinking handle streams content into one row and freezes seconds on finish", () => {
  const buffer = createChatRenderBuffer()
  const changes: string[] = []
  buffer.subscribe(change => changes.push(change.type))
  const start = Date.now() - 2500
  const handle = createThinkingHandle(buffer, "thinking:request-1", start)

  expect(handle.id).toBe("thinking:request-1")
  expect(buffer.snapshot()).toHaveLength(1)
  expect(handle.update("Working through the request")).toBe(true)
  const running = ui(buffer)
  expect(running).toContain('data-row-id="thinking:request-1"')
  expect(running).toContain('data-status="running" data-tool-sweep="active"')
  expect(running).toMatch(/Thinking \([23]s\)/)
  expect(running).toContain("Working through the request")
  expect(running).toContain('aria-expanded="true"')
  expect(running).toContain("chat-thinking__chevron")

  expect(handle.finish("Finished reasoning", start + 4200)).toBe(true)
  expect(handle.update("New content")).toBe(false)
  expect(handle.finish()).toBe(false)
  expect(buffer.snapshot()).toHaveLength(1)
  expect(buffer.snapshot()[0]).toMatchObject({
    id: handle.id, type: "thinking", content: "Finished reasoning",
    lifecycle: { status: "completed", startedAtMs: start, finishedAtMs: start + 4200 },
  })
  const completed = ui(buffer)
  expect(completed).toContain('data-row-id="thinking:request-1"')
  expect(completed).toContain('data-status="completed"')
  expect(completed).not.toContain('data-tool-sweep="active"')
  expect(completed).toContain("Thought for 4s")
  expect(completed).toContain("Finished reasoning")
  expect(completed).not.toContain("Working through the request")
  expect(completed).not.toContain('data-status="running"')
  expect(changes).toEqual(["append", "update", "update"])
})

test("Thinking handle rejects duplicate identities, invalid time and stale row updates", () => {
  const buffer = createChatRenderBuffer()
  expect(() => createThinkingHandle(buffer, " ", 1000)).toThrow()
  expect(() => createThinkingHandle(buffer, "bad-time", -1)).toThrow(RangeError)
  const handle = createThinkingHandle(buffer, "thinking:request-2", 1000)
  expect(() => createThinkingHandle(buffer, "thinking:request-2", 1000)).toThrow()
  expect(() => handle.finish(undefined, 999)).toThrow(RangeError)
  expect(handle.update("Partial")).toBe(true)
  buffer.update(handle.id, { id: handle.id, type: "reply", content: "Different owner" })
  expect(handle.finish("Should not overwrite", 1400)).toBe(false)
  expect(buffer.snapshot()[0]).toMatchObject({ type: "reply", content: "Different owner" })
  const trimmed = createThinkingHandle(buffer, "thinking:request-3", 1000)
  buffer.trimEnd(1)
  expect(trimmed.finish()).toBe(false)
})

test("Restored thinking rows keep their final duration without an active handle", () => {
  const buffer = createChatRenderBuffer([{
    id: "thinking:restored", type: "thinking", content: "Persisted text", seconds: 13,
  }])
  const html = ui(buffer)
  expect(html).toContain("Thought for 13s")
  expect(html).toContain("Persisted text")
  expect(html).not.toContain("Thinking (")
})

test("thinking visibility hides only the UI presentation; transcript data and replies survive", () => {
  const original = getThinkingVisible()
  const buffer = createChatRenderBuffer([
    { id: "thinking:visible", type: "thinking", content: "Private reasoning test content", seconds: 3 },
    { id: "reply:visible", type: "reply", content: "Final answer remains available" },
  ])
  try {
    setThinkingVisible(true)
    const before = ui(buffer)
    expect(before).toContain('data-show-thinking="true"')
    expect(before).toContain("Private reasoning test content")
    setThinkingVisible(false)
    const hidden = ui(buffer)
    expect(hidden).toContain('data-show-thinking="false"')
    expect(hidden).not.toContain("Private reasoning test content")
    expect(hidden).toContain("Final answer remains available")
    expect(buffer.snapshot()).toHaveLength(2)
    expect(buffer.snapshot()[0]).toMatchObject({ type: "thinking", content: "Private reasoning test content" })
    const css = readFileSync(new URL(
      "../../../package/chat-ui-react/src/presentation/chat_container/theme.css", import.meta.url), "utf8")
    expect(css).toMatch(/\[data-show-thinking="false"\] \.transcript-row--thinking\s*\{\s*display:\s*none !important;/)
    setThinkingVisible(true)
    const restored = ui(buffer)
    expect(restored).toContain("Private reasoning test content")
  } finally { setThinkingVisible(original) }
})
