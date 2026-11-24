import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { initialHistoryCommitted } from "../../../package/chat-ui-react/src/presentation/chat_container/scroll_controller.js"

test("initial positioning waits for both history readiness and its React commit", () => {
  const historical = [{ id: "1", type: "reply" as const, content: "First" },
    { id: "2", type: "reply" as const, content: "Last" }]
  expect(initialHistoryCommitted(true, [], historical)).toBe(false)
  // The SSE can clear transcriptLoading before the mounted rows update.
  expect(initialHistoryCommitted(false, [], historical)).toBe(false)
  expect(initialHistoryCommitted(false, historical.slice(0, 1), historical)).toBe(false)
  expect(initialHistoryCommitted(false, historical, historical.slice())).toBe(true)
  expect(initialHistoryCommitted(false, [], [])).toBe(true)
})

test("an obsolete window never triggers initial bottom positioning after another conversation opens", () => {
  const previous = [{ id: "old", type: "reply" as const, content: "Old" }]
  const next = [{ id: "new", type: "reply" as const, content: "New" }]
  expect(initialHistoryCommitted(false, previous, next)).toBe(false)
})

test("Desktop keys each conversation and performs initial scroll in setup only", () => {
  const root = new URL("../../../package/chat-workspace/src/", import.meta.url)
  const runtime = readFileSync(new URL("ui/runtime.public.tsx", root), "utf8")
  const scroll = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/scroll_controller.ts", import.meta.url), "utf8")
  expect(runtime).toMatch(/<ChatContainer\s+loadContainer=\{loadChatContainer\}\s+selectionCore=\{selectionCore\}\s+key=\{view\.viewId\}/)
  expect(runtime).toContain("transcriptLoading={waitingForView}")
  expect(scroll).toContain("initialPositionPending.current = false")
  expect(scroll).toContain('node.scrollTo({ top: node.scrollHeight, behavior: "instant" })')
  expect(scroll).toContain("initialHistoryCommitted(")
  expect(scroll).toContain("previousScrollTop.current = node.scrollTop")
  expect(scroll).not.toContain("openingTail")
})
