import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { ChatContainer } from "../../../package/chat-workspace/src/presentation/chat_container/container.public.js"
import { createChatActivityBuffer, createChatRenderBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/buffers.js"

const renderStatus = (status: string, scrollMode?: "tui") =>
  renderToStaticMarkup(createElement(ChatContainer, {
    scrollMode,
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push() {} },
    activityBuffer: createChatActivityBuffer(status),
  }))

test("Desktop retains the same activity row footprint when status becomes blank", () => {
  const active = renderStatus("Đang suy nghĩ", "tui")
  const finished = renderStatus("", "tui")
  const themeCss = readFileSync(new URL("../../../package/chat-workspace/src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  expect(active).toContain('<div class="activity-row" data-active="true"')
  expect(active).toContain('<span class="activity-row__text">Đang suy nghĩ</span>')
  expect(active).toContain("Đang suy nghĩ")
  expect(finished).toContain('<div class="activity-row" data-active="false"')
  expect(finished).toContain('<span class="activity-row__text"></span>')
  expect(finished).not.toContain("Đang suy nghĩ")
  expect(active).not.toContain('class="spinner"')
  expect(finished).not.toContain('class="spinner"')
  expect((active.match(/class="activity-row"/g) ?? [])).toHaveLength(1)
  expect((finished.match(/class="activity-row"/g) ?? [])).toHaveLength(1)
  // A stable transcript tail line, without introducing another composer bar.
  expect(themeCss).toMatch(/\.hh-chat-container \.activity-row\s*\{[^}]*min-height: calc\(1\.4em \+ 8px\);/)
  expect(themeCss).toMatch(/\.hh-chat-container \.activity-row\s*\{[^}]*flex: none;/)
  expect(themeCss).toContain('.activity-row[data-active="false"] { visibility: hidden; }')
  for (const status of ["Đang gọi mô hình", "Đang dùng công cụ", "Đang trả lời"])
    expect(renderStatus(status, "tui")).toContain(`<span class="activity-row__text">${status}</span>`)
})

test("Status text uses a moving gradient without a spinner or changing the tool presentation", () => {
  const toolCss = readFileSync(new URL("../../../package/chat-workspace/src/presentation/tools/styles.css", import.meta.url), "utf8")
  const containerCss = readFileSync(new URL("../../../package/chat-workspace/src/presentation/chat_container/styles.css", import.meta.url), "utf8")
  expect(toolCss).toContain(".hh-chat-container .activity-row__text:not(:empty) {")
  expect(toolCss).toContain("animation: tool-heading-sweep var(--tool-sweep-pass) linear infinite")
  expect(toolCss).toContain("@keyframes tool-heading-sweep")
  expect(toolCss).toContain("animation: none")
  expect(containerCss).not.toContain("activity-text-scan")
  expect(toolCss).not.toContain("activity-text-scan")
})

test("Activity never creates a second status bar over the existing session bar", () => {
  const markup = renderToStaticMarkup(createElement(ChatContainer, {
    renderBuffer: createChatRenderBuffer(), inputBuffer: { push() {} },
    activityBuffer: createChatActivityBuffer("Đang dùng công cụ"),
    activeSession: { sendId: "send-one", startedAtMs: Date.now(), prompt: "Original session goal" },
  }))
  const dock = markup.indexOf('class="chat-composer-dock"')
  expect(markup.match(/class="composer-session-bar"/g)).toHaveLength(1)
  expect(markup.slice(dock)).toContain("Original session goal")
  expect(markup.slice(dock)).not.toContain("Đang dùng công cụ")
  expect(markup.slice(0, dock)).toContain("Đang dùng công cụ")
})

test("Only composer is docked; activity stays in the transcript, never on the original session bar", () => {
  for (const mode of [undefined, "tui"] as const) {
    for (const status of ["", "Đang suy nghĩ"]) {
      const markup = renderStatus(status, mode)
      const dock = markup.indexOf('class="chat-composer-dock"')
      expect(dock).toBeGreaterThan(markup.indexOf('class="transcript-inner"'))
      expect(markup.slice(0, dock)).toContain('class="activity-row"')
      expect(markup.slice(0, dock)).toContain(`data-active="${Boolean(status)}"`)
      expect(markup.slice(0, dock)).not.toContain('class="composer-area"')
      expect(markup.slice(dock)).not.toContain('class="activity-row"')
      expect(markup.slice(dock)).toContain('class="composer-area"')
    }
  }
})
