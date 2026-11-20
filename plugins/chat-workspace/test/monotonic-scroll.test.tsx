import { selectionCore } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatActivityBuffer, createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"

const render = (status: string, scrollMode?: "tui") =>
  renderToStaticMarkup(createElement(ChatContainer, {
    selectionCore, scrollMode, renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push() {} },
    // Compatibility input deliberately populated: no obsolete state may
    // recreate the extra activity row after an older caller sends a status.
    activityBuffer: createChatActivityBuffer(status),
  }))

test("the independent tail status row is completely absent for every old state", () => {
  for (const mode of [undefined, "tui"] as const) {
    for (const status of [
      "", "Đang chờ kết nối lại", "Kết nối lại thất bại, đang chờ thử tiếp",
      "Đang đóng phiên", "Đã tạm dừng", "Đang suy nghĩ",
      "Đang gọi mô hình", "Đang dùng công cụ", "Đang trả lời",
    ]) {
      const html = render(status, mode)
      expect(html).not.toContain('class="activity-row"')
      expect(html).not.toContain("activity-row__text")
      if (status) expect(html).not.toContain(status)
      expect(html).not.toContain('class="composer-session-bar"')
    }
  }
})

test("the tail status slot and its gradient styles are removed, not hidden", () => {
  const base = new URL("../../../package/chat-ui-react/src/presentation/", import.meta.url)
  const theme = readFileSync(new URL("chat_container/theme.css", base), "utf8")
  const container = readFileSync(new URL("chat_container/styles.css", base), "utf8")
  const tools = readFileSync(new URL("tools/styles.css", base), "utf8")
  const source = readFileSync(new URL("chat_container/container.public.tsx", base), "utf8")
  for (const text of [theme, container, tools, source]) {
    expect(text).not.toContain("activity-row")
    expect(text).not.toContain("ChatActivityRow")
  }
})

test("the composer stays docked but the live work-duration row is not removed", () => {
  const markup = renderToStaticMarkup(createElement(ChatContainer, {
    selectionCore, scrollMode: "tui",
    renderBuffer: createChatRenderBuffer([
      { id: "user-one", type: "user", content: "hello", inputId: "send-one", timestampMs: 1000 },
      { id: "reply-one", type: "reply", content: "work", sendId: "send-one" },
      { id: "duration-one", type: "session_duration", sendId: "send-one",
        sendStartedAtMs: 1000, firstAiRowAtMs: 2000, sessionEndedAtMs: 6000, finalized: true },
    ]),
    inputBuffer: { push() {} },
  }))
  const dock = markup.indexOf('class="chat-composer-dock"')
  const clock = markup.indexOf('data-duration-mode="finalized"')
  expect(clock).toBeGreaterThan(0)
  expect(clock).toBeLessThan(dock)
  expect(markup).toContain("5s")
  expect(markup).not.toContain("activity-row")
  expect(markup.slice(dock)).toContain('class="composer-area"')
})
