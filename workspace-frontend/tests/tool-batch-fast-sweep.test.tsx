import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { RenderToolRow } from "../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import type { ChatRenderItem } from "@hh/desktop-protocol"

const base: Extract<ChatRenderItem, { type: "tool" }> = {
  type: "tool", id: "execute-child-1", name: "read",
  payload: { filePath: "src/main.cpp", output: "native result" },
  lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 101 },
}

const markup = (item: Extract<ChatRenderItem, { type: "tool" }>) =>
  renderToStaticMarkup(<RenderToolRow item={item}/>)

test("fast live Execute child already completed at first paint never invents a running gradient", () => {
  const live = markup({ ...base, activeSessionId: "send-1" })
  expect(live).not.toContain('data-tool-sweep="active"')
  expect(live).toContain('read-tool__heading')
  const laterBatch = markup({ ...base, id: "execute-child-2", activeSessionId: "send-1" })
  expect(laterBatch).not.toContain('data-tool-sweep="active"')
})

test("restored/completed tool history does not replay the running or completion sweep", () => {
  expect(markup(base)).not.toContain('data-tool-sweep="active"')
})

test("normal running tool rows retain their existing sweep without requiring a completed snapshot", () => {
  expect(markup({ ...base, lifecycle: { status: "running", startedAtMs: 100 } }))
    .toContain('data-tool-sweep="active"')
})
