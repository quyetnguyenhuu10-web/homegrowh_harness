import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "@hh/chat-ui-react/container"
import { ChatComposer } from "@hh/chat-ui-react/composer"
import { createChatRenderBuffer, selectionCore } from "../src/ui/presentation.public.js"

test("unconfirmed lifecycle suppresses live clock and thinking sweep without deleting transcript", () => {
  const startedAtMs = Date.now() - 2000
  const buffer = createChatRenderBuffer([
    { type: "user", id: "send", inputId: "send", activeSessionId: "send",
      content: "Keep this user message", timestampMs: startedAtMs },
    { type: "thinking", id: "thinking", content: "Keep this thinking",
      activeSessionId: "send", lifecycle: { status: "running", startedAtMs } },
  ])
  const props = { renderBuffer: buffer, conversationId: "conversation",
    selectionCore, composerComponent: ChatComposer, composerItems: [],
    inputBuffer: { push() {} },
    activeSession: { sendId: "send", startedAtMs, prompt: "Keep this user message" } }
  const running = renderToStaticMarkup(<ChatContainer {...props}/>)
  expect(running).toContain('data-duration-mode="approximate"')
  const unknown = renderToStaticMarkup(<ChatContainer {...props} activeSession={null} activityUnconfirmed/>)
  expect(unknown).toContain('data-activity-unconfirmed="true"')
  expect(unknown).not.toContain('data-duration-mode="approximate"')
  expect(unknown).not.toContain('data-tool-sweep="active"')
  expect(unknown).toContain("Keep this user message")
  expect(buffer.snapshot()).toHaveLength(2)
  const ended = renderToStaticMarkup(<ChatContainer {...props} activeSession={null} activityEnded isSendLive={() => false}/>)
  expect(ended).not.toContain('data-duration-mode="approximate"')
  expect(ended).not.toContain('data-tool-sweep="active"')
  expect(ended).not.toContain('data-activity-unconfirmed="true"')
  expect(ended).toContain("Keep this user message")
  expect(buffer.snapshot()).toHaveLength(2)
})
