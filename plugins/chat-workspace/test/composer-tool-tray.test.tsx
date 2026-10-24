import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ComposerToolTray, formatSessionElapsed } from
  "../../../package/chat-workspace/src/presentation/chat_container/composer_tool_tray.js"
import type { TodoTask } from "../../../package/chat-workspace/src/presentation/tool_renderer.types.js"
import type { WorkspaceAccessApprovalView } from
  "../../../package/chat-workspace/src/presentation/chat_container/types.js"
import type { ChatQueuedDrafts } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"

const tasks: readonly TodoTask[] = [{ content: "Chuẩn bị dự án", status: "in_progress", priority: "medium" }]
const approvals: readonly WorkspaceAccessApprovalView[] = [{
  requestId: "request-one", conversationId: "conversation-one", sendId: "send-one",
  toolCallId: "call-one", path: "D:\\other",
}]
const session = { sendId: "send-one", startedAtMs: Date.now() - 15000,
  prompt: "Kiểm thử việc sửa thanh trạng thái phiên hiện tại." }
const html = (todo?: readonly TodoTask[], access: readonly WorkspaceAccessApprovalView[] = []) =>
  renderToStaticMarkup(<ComposerToolTray session={session} tasks={todo}
    approvals={access} onDecision={() => {}}/>)
const queuedDrafts: ChatQueuedDrafts = {
  drafts: [
    { type: "send", id: "draft-one", conversationId: "conversation-one", text: "Tin nhắn thứ nhất",
      items: {}, status: "queued" },
    { type: "send", id: "draft-two", conversationId: "conversation-one", text: "Tin nhắn thứ hai",
      items: {}, status: "queued" },
  ],
  onRemove: () => {},
  onConfirm: () => {},
}

test("active Session always has its MintDim-like bar even without optional tools", () => {
  const output = html()
  expect(output).toContain("Đang làm việc trong")
  expect(output).toContain(session.prompt)
  expect(output).not.toContain("Đang hoạt động")
  expect(output).not.toContain('class="composer-tool-pill__notice"')
  expect(output).not.toContain('class="composer-tool-pill"')
  expect(output).not.toContain('class="workspace-access-prompt"')
  expect(output).not.toContain('class="todo-write-popup"')
})
test("elapsed time formats seconds, minutes and hours from Host start time", () => {
  expect(formatSessionElapsed(9.2)).toBe("9s")
  expect(formatSessionElapsed(65)).toBe("1p 05s")
  expect(formatSessionElapsed(3662)).toBe("1h 01p 02s")
  expect(formatSessionElapsed(-9)).toBe("0s")
})

test("prompt, Todo and approval labels reuse project-conversation fade and hover reveal", () => {
  const output = html(tasks, approvals)
  const css = readFileSync(new URL(
    "../../../package/chat-workspace/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")
  expect(output.match(/class="composer-reveal-text /g)).toHaveLength(3)
  expect(output).toContain('class="composer-reveal-text composer-session-bar__prompt"')
  expect(output).toContain('class="composer-reveal-text composer-tool-pill__label"')
  expect(output).toContain('title="' + session.prompt + '"')
  expect(css).toContain("calc(100% - 18px)")
  expect(css).toContain(".composer-reveal-text.is-overflowing")
  expect(css).toContain(".composer-tool-pill__item:hover .composer-reveal-text.is-overflowing")
  expect(css).toContain("@keyframes composer-project-title-reveal")
  expect(css).toContain("@media (prefers-reduced-motion: reduce)")
  expect(output).toContain('aria-expanded="false"')
})

test("Todo alone shows the requested label and stays closed until clicked", () => {
  const output = html(tasks)
  expect(output).toContain("Danh sách công việc")
  expect(output.match(/class="composer-tool-pill__notice"/g)).toHaveLength(1)
  expect(output).toContain('data-panel="todo" aria-expanded="false"')
  expect(output).not.toContain('data-panel="approval"')
  expect(output).not.toContain('class="todo-write-popup"')
})

test("one, two or three tool notifications size to their actual labels, without reserved slots", () => {
  const css = readFileSync(new URL(
    "../../../package/chat-workspace/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.composer-tool-pill\s*\{[^}]*width: max-content;[^}]*flex: 0 1 auto;[^}]*margin-left: auto;/)
  expect(css).toMatch(/\.composer-tool-pill__item\s*\{[^}]*display: flex;[^}]*gap: 4px;[^}]*flex: 0 1 auto;/)
  expect(css).not.toMatch(/(?:width|flex): (?:220|440|660)px/)
  expect(css).toMatch(/\.composer-tool-pill__label\s*\{[^}]*flex: 0 1 auto;/)
  expect(css).toMatch(/\.composer-tool-pill__notice\s*\{[^}]*position: static;[^}]*flex: 0 0 6px;/)
  expect(css).toContain("padding: 4px 14px 4px 8px")
  expect(html(tasks).match(/class="composer-tool-pill__item"/g)).toHaveLength(1)
  expect(html(undefined, approvals).match(/class="composer-tool-pill__item"/g)).toHaveLength(1)
  expect(html(tasks, approvals).match(/class="composer-tool-pill__item"/g)).toHaveLength(2)
})

test("an outstanding workspace request has its own closed approval notification", () => {
  const output = html(undefined, approvals)
  expect(output).toContain("Yêu cầu phê duyệt từ Agent")
  expect(output.match(/class="composer-tool-pill__notice"/g)).toHaveLength(1)
  expect(output).toContain('data-panel="approval" aria-expanded="false"')
  expect(output).not.toContain('data-panel="todo"')
  expect(output).not.toContain('class="workspace-access-prompt"')
})

test("two notifications share one pill with independent content-width buttons", () => {
  const output = html(tasks, approvals)
  expect(output.match(/class="composer-tool-pill__item"/g)).toHaveLength(2)
  expect(output.match(/class="composer-tool-pill__notice"/g)).toHaveLength(2)
  expect(output.match(/aria-expanded="false"/g)).toHaveLength(2)
  expect(output.match(/class="composer-tool-pill" role="group"/g)).toHaveLength(1)
  expect(output.indexOf('data-panel="todo"')).toBeLessThan(output.indexOf('data-panel="approval"'))
  expect(output).not.toContain('class="todo-write-popup"')
  expect(output).not.toContain('class="workspace-access-prompt"')
  const css = readFileSync(new URL(
    "../../../package/chat-workspace/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")
  expect(css).toContain("width: max-content")
  expect(css).toContain(".composer-tool-pill__item + .composer-tool-pill__item")
  expect(css).toContain("font: 500 14px")
  expect(css).toContain("border-radius: 18px 18px 0 0")
  expect(css).toContain("--composer-session-surface: #303030")
  expect(css).toMatch(/\.composer-session-bar\s*\{[^}]*background: var\(--composer-session-surface\);/)
  expect(css).toMatch(/\.composer-tool-pill\s*\{[^}]*background: transparent;[^}]*box-shadow: none;/)
  expect(css).toMatch(/\.composer-tool-pill__item\[aria-expanded="true"\],\s*\.hh-chat-container \.composer-tool-pill__item:hover\s*\{[^}]*background: var\(--md-composer\);/)
  expect(css).toMatch(/\.composer-session-bar__headline\s*\{[^}]*color: #a3a3a3;/)
  expect(css).toMatch(/\.composer-session-bar__elapsed\s*\{[^}]*color: inherit;/)
  expect(css).toMatch(/\.composer-session-bar__prompt\s*\{[^}]*color: #f2f2f2;/)
  expect(css).toContain("border: 1px solid rgba(255, 255, 255, .09)")
  expect(css).toContain("background: #22c55e")
  expect(css).toContain("align-self: flex-start")
  expect(css).toContain("display: flex")
  expect(css).not.toContain(".composer-session-bar__activity")
  expect(css).not.toContain(".composer-session-bar__details")
  expect(css).not.toContain("touch-action")
  expect(css).toContain("@keyframes hh-tool-pill-arrive")
  expect(css).toContain('data-open="true"')
  expect(css).toContain("grid-template-rows: 0fr")
  expect(css).toContain("grid-template-rows: 1fr")
  expect(css).toContain("visibility 0s linear 220ms")
  expect(css).toContain("visibility 0s;")
  expect(css).toContain("220ms cubic-bezier(.22, 1, .36, 1)")
  expect(css).toContain("@starting-style")
  expect(css).toContain("overflow: hidden")
  expect(css).toContain("200ms cubic-bezier(.22, 1, .36, 1)")
  expect(css).toContain("opacity: 0")
  expect(css).toContain("translateY(7px) scale(.993)")
  expect(css).toContain("@media (prefers-reduced-motion: reduce)")
})

test("three notifications are three equal segments of ONE pill, never a detached queue pill", () => {
  const output = renderToStaticMarkup(<ComposerToolTray session={session} tasks={tasks}
    approvals={approvals} queuedDrafts={queuedDrafts} onDecision={() => {}}/>)
  const css = readFileSync(new URL(
    "../../../package/chat-workspace/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")
  expect(output.match(/class="composer-tool-pill" role="group"/g)).toHaveLength(1)
  expect(output.match(/class="composer-tool-pill__item"/g)).toHaveLength(3)
  expect(output.indexOf('data-panel="todo"')).toBeLessThan(output.indexOf('data-panel="approval"'))
  expect(output.indexOf('data-panel="approval"')).toBeLessThan(output.indexOf('data-panel="queued-messages"'))
  expect(output).toContain("Tin nhắn chờ")
  expect(output.match(/class="composer-tool-pill__notice"/g)).toHaveLength(3)
  expect(output).toContain('data-panel="queued-messages" aria-haspopup="dialog" aria-expanded="false"')
  expect(output).not.toContain("composer-tool-pill--queue")
  expect(output).not.toContain('aria-label="Hàng đợi tin nhắn"')
  expect(css).not.toContain(".composer-tool-pill:has(> .composer-tool-pill__item:nth-child(3))")
  expect(css).toContain(".composer-tool-pill__item + .composer-tool-pill__item")
  expect(css).toContain("max-height: min(360px, 45vh)")
  expect(css).toContain("overflow-y: auto")
  expect(css).toMatch(/\.composer-tool-tray__popup\s*\{[^}]*width: 100%;[^}]*margin-left: 0;/)
  expect(css).toMatch(/\.composer-tool-tray__popup\[data-open="true"\]\s*\{[^}]*margin-bottom: 8px;/)
  expect(css).toMatch(/\.composer-tool-tray__popup--queue\s*\{[^}]*background: var\(--composer-session-surface\);/)
  expect(css).toMatch(/\.composer-tool-tray__popup \.todo-write-popup\s*\{[^}]*background: var\(--composer-session-surface\);/)
  expect(css).toMatch(/\.composer-tool-tray__popup--queue \.composer-tool-tray__popup-content\s*\{[^}]*padding: 0;/)
  expect(css).toMatch(/\.composer-tool-tray__popup--queue \.composer-draft-queue\s*\{[^}]*padding: 10px;/)
})

test("a queue-only pill disappears when the last waiting message is removed", () => {
  const output = renderToStaticMarkup(<ComposerToolTray session={session}
    approvals={[]} queuedDrafts={{ ...queuedDrafts, drafts: [] }}/>)
  expect(output).not.toContain('class="composer-tool-pill"')
  expect(output).not.toContain('data-panel="queued-messages"')
  expect(output).not.toContain('composer-tool-tray__popup--queue')
})

test("when the queue empties, Todo and approval remain one pill with two segments", () => {
  const output = renderToStaticMarkup(<ComposerToolTray session={session}
    approvals={approvals} tasks={tasks} queuedDrafts={{ ...queuedDrafts, drafts: [] }}/>)
  expect(output.match(/class="composer-tool-pill" role="group"/g)).toHaveLength(1)
  expect(output.match(/class="composer-tool-pill__item"/g)).toHaveLength(2)
  expect(output).toContain('data-panel="todo"')
  expect(output).toContain('data-panel="approval"')
  expect(output).not.toContain('data-panel="queued-messages"')
})
