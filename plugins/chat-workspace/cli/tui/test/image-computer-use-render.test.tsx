/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { renderTool } from "../src/chat_container/container.public.js"

test("View Image tool renders local and remote sources and errors as ordinary TUI rows", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("view_image", {
        source: "assets/cat.png", sourceKind: "path", success: true,
        image: { asset_id: "sha256:deadbeef", mime_type: "image/png", size_bytes: 1536 },
      })}
      {renderTool("view_image", {
        source: "https://example.com/image.jpg", sourceKind: "url", success: true,
        image: { asset_id: "sha256:abc", mime_type: "image/jpeg", size_bytes: 2048 },
      })}
      {renderTool("view_image", {
        source: "secret.jpg", sourceKind: "path", success: false, image: null,
        failureMessage: "File not found", error: {
          source: "view_image", operation: "read", type: "not_found",
          message: "File not found", data: [], causes: [],
        },
      })}
    </box>
  ), { width: 95, height: 26 })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("View Image")
    expect(frame).toContain("assets/cat.png")
    expect(frame).toContain("https://example.com/image.jpg")
    expect(frame).toContain("File not found")
    expect(frame).not.toContain("deadbeef") // hidden metadata until expanded
  } finally { ui.renderer.destroy() }
})

test("View Image detail rows expand on click and never show image bytes", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("view_image", {
        source: "D:/photos/image.png", sourceKind: "path", success: true,
        image: { asset_id: "sha256:abc123", mime_type: "image/png", size_bytes: 2048 },
      })}
    </box>
  ), { width: 100, height: 18 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("2.0 KiB")
    await ui.mockMouse.click(7, 1)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("2.0 KiB")
    expect(ui.captureCharFrame()).toContain("sha256:abc123")
  } finally { ui.renderer.destroy() }
})
