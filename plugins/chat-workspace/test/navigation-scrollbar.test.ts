import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const adapter = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/navigation/styles.css", import.meta.url), "utf8")
const vendored = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/navigation/LeftPanel.css", import.meta.url), "utf8")

test("outer conversation navigation shows the chat-style scrollbar inside the clipped viewport", () => {
  const viewport = adapter.match(/\.hh-ui \.left-panel__scroll-region\s*\{([^}]*)\}/)?.[1] ?? ""
  const rule = adapter.match(/\.hh-ui \.left-panel__nav\s*\{([^}]*)\}/)?.[1] ?? ""
  expect(viewport).toContain("margin-right: -10px;")
  expect(viewport).toContain("overflow: hidden;")
  expect(rule).toContain("margin-right: 0;")
  expect(rule).toContain("padding-right: 10px;")
  expect(rule).toContain("scrollbar-gutter: stable;")
  expect(rule).toContain("scrollbar-color: rgba(255,255,255,.16) transparent;")
  expect(adapter).toContain(".hh-ui .left-panel__nav::-webkit-scrollbar-thumb")
})

test("collapsed repository conversation scrollbars remain hidden until hover or focus", () => {
  expect(vendored).toMatch(/\.left-panel__project-conversation-viewport\.is-collapsed\s+\.left-panel__project-conversation-list\s*\{[^}]*scrollbar-color:\s*transparent transparent;/)
  expect(vendored).toContain(".left-panel__project-conversation-viewport.is-collapsed:hover")
  expect(vendored).toContain(".left-panel__project-conversation-viewport.is-collapsed:focus-within")
  expect(adapter).not.toMatch(/\.hh-ui \.left-panel__project-conversation-viewport\.is-collapsed\s+\.left-panel__project-conversation-list/)
})
