import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { ConversationSplitLayout } from "../src/navigation/split_layout.public.js"
import { createConversationNavigationState } from "../src/navigation/state.public.js"
import { constrainNavigationWidth } from "../src/navigation/split_bar.js"

test("split width respects navigation bounds and preserves 320px for chat", () => {
  expect(constrainNavigationWidth(400, 1000)).toBe(400)
  expect(constrainNavigationWidth(900, 1000)).toBe(520)
  expect(constrainNavigationWidth(800, 600)).toBe(274)
  expect(constrainNavigationWidth(20, 1000)).toBe(180)
})

test("split component renders independently owned conversation navigation and chat region", () => {
  const html = renderToStaticMarkup(createElement(ConversationSplitLayout, {
    navigation: { items: [], state: createConversationNavigationState(), requestBuffer: { push() {} } },
  }, createElement("section", { id: "independent-chat" }, "Chat")))
  expect(html).toContain('aria-valuenow="280"')
  expect(html).toContain('aria-orientation="vertical"')
  expect(html).toContain('tabindex="0"')
  expect(html.indexOf("left-panel-host")).toBeLessThan(html.indexOf("hh-navigation-split"))
  expect(html.indexOf("hh-navigation-split")).toBeLessThan(html.indexOf("independent-chat"))
})
