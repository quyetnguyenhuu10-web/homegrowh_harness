import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const base = new URL("../../../package/chat-ui-react/src/presentation/chat_container/", import.meta.url)
const theme = readFileSync(new URL("theme.css", base), "utf8")
const groups = readFileSync(new URL("tool_group_spacing.css", base), "utf8")
const bubble = readFileSync(new URL("user_bubble.tsx", base), "utf8")

function rule(source: string, selector: string): string {
  const start = source.indexOf(selector + " {")
  expect(start).toBeGreaterThanOrEqual(0)
  return source.slice(start, source.indexOf("}", start) + 1)
}

test("a collapsed user message uses disclosure instead of its own wheel viewport", () => {
  const css = rule(theme, '.hh-chat-container .user-bubble__content[data-collapsed="true"]')
  expect(css).toContain("max-height: 8lh;")
  expect(css).toMatch(/overflow:\s*hidden;/)
  expect(css).not.toMatch(/overflow-y:\s*auto/)
  expect(bubble).toContain("Xem thêm")
  expect(bubble).not.toContain("có thể cuộn")
  expect(bubble).not.toContain("tabIndex={collapsed")
})

test("tool group retains its bounded, independently scrollable viewport", () => {
  const css = rule(groups, ".hh-chat-container .tool-group__scroll")
  expect(groups).toContain("--tool-group-max-height: 240px")
  expect(css).toContain("max-height: var(--tool-group-max-height)")
  expect(css).toMatch(/overflow:\s*auto;/)
  expect(css).toMatch(/overscroll-behavior-y:\s*contain;/)
})
