/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render, useKeyboard } from "@opentui/solid"
import { onCleanup } from "solid-js"

import { createChatContainer, createChatRenderBuffer, createErrorBanner } from "../src/index.js"

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

const banner = createErrorBanner()
const content = createChatRenderBuffer([
  {
    id: "demo",
    type: "reply",
    content: [
      "# Error Banner — Live Demo",
      "",
      "**1** — Error (red)",
      "",
      "**2** — Warning (yellow)",
      "",
      "**3** — Success (green)",
      "",
      "Click **Copy raw** inside the top-right toast to copy the complete JSON.",
      "",
      "Each banner disappears automatically after **10 seconds**.",
      "",
      "**0** — Dismiss immediately",
      "",
      "**Esc** or **Ctrl+C** — Exit demo",
    ].join("\n"),
  },
])

function show(status: "error" | "warning" | "success"): void {
  const cases = {
    error: ["Provider compaction failed", "http_error", 500],
    warning: ["Context window nearing its limit", "context_warning", 80],
    success: ["Request completed successfully", "completed", 200],
  } as const
  const [summary, type, code] = cases[status]
  const raw = JSON.stringify({
    source: status === "warning" ? "sessions" : "provider",
    operation: "request",
    type,
    message: summary,
    data: [{ status_code: code, model: "bonsai-2", example: true }],
    causes: status === "error"
      ? [{
        source: "provider",
        operation: "request",
        type: "http_error",
        message: "Upstream responded with HTTP 500",
        data: [{ response_body: "Example provider failure" }],
        causes: [],
      }]
      : [],
  }, null, 2)
  content.push({ type: "error_banner", summary, raw, status })
}

function Demo() {
  useKeyboard((key) => {
    if (key.name === "1") show("error")
    else if (key.name === "2") show("warning")
    else if (key.name === "3") show("success")
    else if (key.name === "0") banner.dismiss()
    else if (key.name === "escape") {
      banner.dispose()
      renderer.destroy()
    }
  })
  onCleanup(() => banner.dispose())

  return createChatContainer({
    renderBuffer: content,
    inputBuffer: { push() {} },
    errorBanner: banner,
    placeholder: "Use keys 1 / 2 / 3 to trigger a banner",
  })
}

await render(() => <Demo />, renderer)
show("error")
