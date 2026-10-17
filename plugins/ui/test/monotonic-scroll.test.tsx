import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { ChatContainer } from "../src/chat_container/container.public.js"
import { createChatActivityBuffer, createChatRenderBuffer } from "../src/chat_container/buffers.js"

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
  expect(active).toContain('<div class="activity-row">')
  expect(active).toContain('<span class="activity-row__text">Đang suy nghĩ</span>')
  expect(active).toContain("Đang suy nghĩ")
  expect(finished).toContain('<div class="activity-row">')
  expect(finished).toContain('<span class="activity-row__text"></span>')
  expect(finished).not.toContain("Đang suy nghĩ")
  expect(active).not.toContain('class="spinner"')
  expect(finished).not.toContain('class="spinner"')
  expect((active.match(/class="activity-row"/g) ?? [])).toHaveLength(1)
  expect((finished.match(/class="activity-row"/g) ?? [])).toHaveLength(1)
})

test("Status text uses a moving gradient without a spinner or changing the tool presentation", () => {
  const toolCss = readFileSync(new URL("../src/tools/styles.css", import.meta.url), "utf8")
  const containerCss = readFileSync(new URL("../src/chat_container/styles.css", import.meta.url), "utf8")
  expect(toolCss).toContain(".hh-chat-container .activity-row__text:not(:empty) {")
  expect(toolCss).toContain("animation: tool-heading-sweep 3s linear infinite")
  expect(toolCss).toContain("@keyframes tool-heading-sweep")
  expect(toolCss).toContain("animation: none")
  expect(containerCss).not.toContain("activity-text-scan")
  expect(toolCss).not.toContain("activity-text-scan")
})

test("Monotonic scroll is opt-in; original UI still hides idle activity", () => {
  expect(renderStatus("")).not.toContain('class="activity-row"')
  expect(renderStatus("Đang suy nghĩ")).toContain('class="activity-row"')
})
