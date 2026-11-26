import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { terminal } from "../../../package/chat-ui-react/src/presentation/tools/terminal/render_terminal.js"

// Render with the SDK's React DOM instance; the plugin has a separate install.
const sdkRequire = createRequire(new URL("../../../package/chat-ui-react/package.json", import.meta.url))
const { renderToStaticMarkup } = sdkRequire("react-dom/server") as typeof import("react-dom/server")

// Feedback(1).svg and Comment.svg are distinct icons for different states.
const feedbackPath = "M6.5 25.5v4c.016 2.812 1.344 2.375 2.328 1.531L14.5 25.91v2.59c0 2.43.56 3 3 3h9s5.209 6.125 5.25 6.084c.75.916 2.781.604 2.75-1.084v-5h3c2.45 0 3-.609 3-3v-15c0-2.4-.59-3-3-3h-10v-2c0-2.47-.46-3-3-3h-21c-2.36 0-3 .51-3 3v13c0 2.439.55 4 3 4zm25 3v4.721l-4-4.721h-9c-.75 0-1-.27-1-1v-13c0-.67.31-1 1-1h18c.689 0 1 .37 1 .94V27.5c0 .721-.359 1-1 1z"
const reviewPath = "M29.5 30.5h7c2.529 0 3-.529 3-3v-21c0-2.41-.59-3-3-3h-32c-2.47 0-3 .53-3 3v20.971c0 2.469.41 3.029 3 3.029h13s9.562 8.756 10.75 9.812c.422.375 1.281.172 1.25-.812zm-22-9h21v3h-21zm0-6h13v3h-13zm0-6h26v3h-26z"

test("TerminalRun pty=false uses distinct icons for sending and reviewing feedback", () => {
  const args = { command: "echo hello", pty: false }
  const pending = {
    action: "run", arguments: args, result: { terminalId: "term-1", pty: false },
    success: true, status: "running" as const,
    earlyFinishPendingResult: true, finishEarly: { toolCallId: "tool-1" },
  }
  const requests = { push() {} }
  const html = renderToStaticMarkup(terminal(pending, requests))
  expect(html).toContain('class="terminal-finish-early__trigger"')
  expect(html).toContain('aria-label="Gửi phản hồi cho model"')
  expect(html).toContain('viewBox="0 0 42 42"')
  expect(html).toContain(`d="${feedbackPath}"`)
  expect(html).not.toContain(`d="${reviewPath}"`)
  expect(html).toContain('fill="currentColor"')
  expect(html).not.toContain("message-square-plus")

  const pty = renderToStaticMarkup(terminal({
    ...pending, arguments: { command: "echo hello", pty: true },
    result: { terminalId: "term-1", pty: true },
  }, requests))
  expect(pty).not.toContain('class="terminal-finish-early__trigger"')

  const sent = renderToStaticMarkup(terminal({
    ...pending, result: { terminalId: "term-1", pty: false,
      status: "stopped_by_user", userMessage: "Đã nhận" },
    status: "completed", earlyFinishPendingResult: false,
  }, requests))
  expect(sent).toContain('aria-label="Xem thông điệp đã gửi"')
  expect(sent).toContain(`d="${reviewPath}"`)
  expect(sent).not.toContain(`d="${feedbackPath}"`)
})
