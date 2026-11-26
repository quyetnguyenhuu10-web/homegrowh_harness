import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"

test("user messages remain in normal transcript flow without sticky positioning or push-off logic", () => {
  const directory = resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container")
  const source = readFileSync(resolve(directory, "container.public.tsx"), "utf8")
  const scroll = readFileSync(resolve(directory, "scroll_controller.ts"), "utf8")
  const css = readdirSync(directory).filter(name => name.endsWith(".css"))
    .map(name => readFileSync(resolve(directory, name), "utf8")).join("\n")
  expect(source).not.toContain("pinned_user")
  expect(source).not.toContain("pinnedUser")
  expect(source).not.toContain("stickyOverflow")
  expect(source).not.toContain("--pinned-user-push")
  expect(scroll).not.toContain("onGeometry")
  expect(css).not.toMatch(/\.transcript-row--user[^{}]*\{[^{}]*position\s*:\s*sticky/)
  expect(css).not.toContain("--pinned-user-push")
  expect(css).not.toContain("data-sticky-overflow")
  const render = createChatRenderBuffer([
    { id: "user-1", type: "user", content: "Original question" },
    { id: "ai-1", type: "reply", content: "Answer" },
    { id: "user-2", type: "user", content: "Follow-up question" },
  ])
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={render} inputBuffer={{ push() {} }}/>)
  expect((html.match(/class="user-bubble"/g) ?? [])).toHaveLength(2)
  expect((html.match(/data-row-id="user-[12]"/g) ?? [])).toHaveLength(2)
  expect(html.indexOf('data-row-id="user-1"')).toBeLessThan(html.indexOf('data-row-id="ai-1"'))
  expect(html.indexOf('data-row-id="ai-1"')).toBeLessThan(html.indexOf('data-row-id="user-2"'))
})
