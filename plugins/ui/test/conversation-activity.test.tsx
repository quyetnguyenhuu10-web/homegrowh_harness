import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createConversationActivityState } from "../src/navigation/activity.public.js"
import { createConversationNavigationState } from "../src/navigation/state.public.js"
import { ConversationNavigation } from "../src/navigation/navigation.public.js"

test("conversation spinner is independent of selection and late starts cannot resurrect finished sends", () => {
  const activity = createConversationActivityState()
  activity.observe({ conversationId: "a", sendId: "a1", status: "running" })
  activity.observe({ conversationId: "b", sendId: "b1", status: "running" })
  const state = createConversationNavigationState("b", null)
  const render = () => renderToStaticMarkup(createElement(ConversationNavigation, { activity, state,
    items: [{ kind: "conversation", id: "a", title: "Alpha" }, { kind: "conversation", id: "b", title: "Beta" }],
    requestBuffer: { push() {} } }))
  expect((render().match(/aria-label="Đang hoạt động"/g) ?? [])).toHaveLength(2)
  activity.observe({ conversationId: "a", sendId: "a1", status: "failed" })
  activity.observe({ conversationId: "a", sendId: "a1", status: "running" })
  expect(activity.isRunning("a")).toBe(false)
  expect(activity.isRunning("b")).toBe(true)
  expect((render().match(/aria-label="Đang hoạt động"/g) ?? [])).toHaveLength(1)
  activity.observe({ conversationId: "b", sendId: "b1", status: "completed" })
  expect(render()).not.toContain('aria-label="Đang hoạt động"')
})
