import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const chatSource = (name: string) => readFileSync(
  new URL(`../../../package/chat-workspace/src/presentation/chat_container/${name}`, import.meta.url), "utf8")

test("composer's upper edge fades the transcript like the tool-group scroll mask", () => {
  const theme = chatSource("theme.css")
  const tool = chatSource("tool_group_spacing.css")
  const controller = chatSource("scroll_controller.ts")
  const container = chatSource("container.public.tsx")

  expect(tool).toContain('--tool-group-fade-bottom: 32px')
  expect(theme).toContain('--chat-transcript-fade-bottom: 0px')
  expect(theme).toContain('mask-image: linear-gradient(to bottom')
  expect(theme).toContain('transparent 100%')
  expect(theme).toMatch(/\.chat-transcript\[data-shadow-bottom="true"\]\s*\{[^}]*--chat-transcript-fade-bottom:\s*32px;/)
  expect(controller).toContain('const value = String((layout.current?.viewportSize.maximum ?? 0) - node.scrollTop > 1)')
  expect(controller).toContain('if (node.dataset.shadowBottom !== value) node.dataset.shadowBottom = value')
  expect(controller).toContain('refreshBottomFade(node)')
  expect(container.indexOf('className="chat-transcript"')).toBeLessThan(container.indexOf('<ChatComposer'))
})
