/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { grep } from "../src/tools/grep/index.js"

// Headless regression: never bind the test runner's real stdin.
test("grep fixture renders and releases its owned renderer", async () => {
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
        {grep(
          "WebFetch",
          "D:/homegrowh_harness/plugins/tui",
          ["*.tsx", "*.ts"],
          true,
          {
            title: "WebFetch",
            metadata: { matches: 3, truncated: false },
            output: "this output must not be rendered",
          },
        )}

        {grep(
          "missing-pattern",
          "",
          [],
          true,
          {
            title: "missing-pattern",
            metadata: { matches: 0, truncated: false },
            output: "No files found",
          },
        )}

        {grep(
          "[invalid",
          "D:/homegrowh_harness",
          [],
          false,
          null,
          "Invalid regex pattern",
        )}
      </scrollbox>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Grep")
    expect(frame).toContain("Invalid regex pattern")
  } finally {
    ui.renderer.destroy()
  }
})
