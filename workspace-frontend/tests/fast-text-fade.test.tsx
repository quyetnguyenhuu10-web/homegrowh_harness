import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { initialReplyFade } from "../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { StreamdownReply } from "../../package/chat-ui-react/src/presentation/chat_container/streamdown_renderer.js"

const rendering = {
  plugins: {}, rehypePlugins: [],
  attachClipboard: () => () => {},
  attachHeaderLabels: () => () => {},
}

test("live reply without a surviving tokenStream still fades when first mounted", () => {
  expect(initialReplyFade({
    id: "reply-batch-two", type: "reply", content: "Done",
    activeSessionId: "send-1",
  }, "flowtoken-fade")).toBe(true)
  expect(initialReplyFade({
    id: "reply-batch-three", type: "reply", content: "Sending",
    tokenStream: { ownerId: "stream-3", frame: 4 },
  }, "flowtoken-fade")).toBe(true)
})

test("historic text and other rows are never animated on mount", () => {
  expect(initialReplyFade({ id: "old", type: "reply", content: "Done" }, "flowtoken-fade")).toBe(false)
  expect(initialReplyFade({ id: "old", type: "reply", content: "Done", activeSessionId: "send" })).toBe(false)
  expect(initialReplyFade({ id: "msg", type: "user", content: "Hello", activeSessionId: "send" }, "flowtoken-fade")).toBe(false)
})

test("Streamdown still outputs animated text spans in streaming mode", () => {
  const live = renderToStaticMarkup(<StreamdownReply content="Hello from the second batch" streaming rendering={rendering}/>)
  expect(live).toContain("data-sd-animate")
  const historic = renderToStaticMarkup(<StreamdownReply content="Hello from the second batch" streaming={false} rendering={rendering}/>)
  expect(historic).not.toContain("data-sd-animate")
})
