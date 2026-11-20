/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { write } from "../src/tools/write/index.js"

// Headless regression: never bind the test runner's real stdin.
test("write fixture renders and releases its owned renderer", async () => {
  const content = Array.from(
    { length: 18 },
    (_, index) => index === 2
      ? `line ${index + 1} ${"very-long-content-".repeat(8)}`
      : `line ${index + 1}`,
  ).join("\n")

  const ui = await testRender(
    () => (
      <scrollbox
        width="100%"
        height="100%"
        scrollX={false}
        scrollY={true}
        focusable={true}
        horizontalScrollbarOptions={{ visible: false }}
        contentOptions={{ flexDirection: "column" }}
      >
        {write(
          content,
          "D:/homegrowh_harness/plugins/tui/src/tools/write/very-long-file-name.tsx",
          true,
        )}

        {write(
          "failed content",
          "D:/missing/file.ts",
          false,
          "write failed",
        )}
      </scrollbox>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Write")
    expect(frame).toContain("write failed")
  } finally {
    ui.renderer.destroy()
  }
})
