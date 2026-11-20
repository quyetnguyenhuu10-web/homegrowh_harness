import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { groupToolRuns } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"

test("Desktop composer shows Stop and Pause for an active Session, then only Send", () => {
  const props = { composerItems: [], inputBuffer: { push() {} }, pinToBottom() {} }
  const running = renderToStaticMarkup(<ChatComposer selectionCore={selectionCore} {...props} canCancel/>)
  expect(running).toContain('aria-label="Dừng phiên hiện tại"')
  expect(running).toContain('aria-label="Tạm dừng phiên hiện tại"')
  expect(running).not.toContain('aria-label="Gửi tin nhắn"')
  const idle = renderToStaticMarkup(<ChatComposer selectionCore={selectionCore} {...props}/>)
  expect(idle).toContain('aria-label="Gửi tin nhắn"')
  expect(idle).not.toContain('aria-label="Dừng phiên hiện tại"')
  expect(idle).not.toContain('aria-label="Tạm dừng phiên hiện tại"')
})

test("Native failed Cancel is displayed as failure, never a successful completion", () => {
  const buffer = createChatRenderBuffer([{
    id: "cancel:owner:send:18", type: "tool", name: "cancel",
    payload: { status: "failed", error: { message: "native cancellation failure" } },
    lifecycle: { status: "failed", startedAtMs: 100, finishedAtMs: 130 },
  }])
  const markup = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  expect(markup).toContain('data-row-id="cancel:owner:send:18"')
  expect(markup).toContain('data-tool-status="failed"')
  expect(markup).toContain('data-status="failed"')
  expect(markup).toContain("Dừng phiên thất bại")
  expect(markup).not.toContain('data-tool-sweep="active"')
})

test("Cancel separator stays outside collapsed or scrollable tool groups", () => {
  const task = { id: "tool:one", type: "tool" as const, name: "TerminalRun",
    payload: { command: "long task" }, lifecycle: { status: "running" as const, startedAtMs: 100 } }
  const cancellation = { id: "cancel:owner:send:18", type: "tool" as const, name: "cancel",
    payload: { status: "running" as const }, lifecycle: { status: "running" as const, startedAtMs: 101 } }
  const anotherTask = { ...task, id: "tool:two" }
  const groups = groupToolRuns([task, cancellation, anotherTask])
  expect(groups).toHaveLength(3)
  expect(groups[1]).toEqual([cancellation])
  const markup = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore}
    renderBuffer={createChatRenderBuffer([task, cancellation, anotherTask])}
    inputBuffer={{ push() {} }}/>)
  expect(markup).toContain('data-row-id="cancel:owner:send:18"')
  // Both ordinary tools get a separate scroll viewport. The middle Cancel
  // is a standalone transcript row, never a hidden child of either viewport.
  const cancelAt = markup.indexOf('data-row-id="cancel:owner:send:18"')
  const before = markup.slice(0, cancelAt)
  const after = markup.slice(cancelAt)
  expect(before).toContain('class="tool-group__scroll"')
  expect(after).toContain('class="tool-group__scroll"')
  expect(after.slice(0, after.indexOf('class="tool-group__scroll"'))).toContain("Phiên đang dừng")
})
