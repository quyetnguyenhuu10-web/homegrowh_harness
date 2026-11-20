/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { glob } from "../src/tools/glob/index.js"

// Headless regression: never bind the test runner's real stdin.
test("glob fixture renders and releases its owned renderer", async () => {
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
        {glob(
          "**/*.tsx",
          "D:/homegrowh_harness/plugins/tui",
          true,
          {
            title: "D:/homegrowh_harness/plugins/tui",
            metadata: { count: 3, truncated: false },
            output: [
              "D:/homegrowh_harness/plugins/tui/src/tools/web/index.tsx",
              "D:/homegrowh_harness/plugins/tui/src/tools/edit/index.tsx",
              "D:/homegrowh_harness/plugins/tui/src/tools/glob/index.tsx",
            ].join("\n"),
          },
        )}

        {glob(
          "**/*.missing",
          "D:/homegrowh_harness/plugins/tui",
          true,
          {
            title: "D:/homegrowh_harness/plugins/tui",
            metadata: { count: 0, truncated: false },
            output: "No files found",
          },
        )}

        {glob(
          "**/*.ts",
          "D:/missing",
          false,
          null,
          "glob path must be an existing directory: D:/missing",
        )}
      </scrollbox>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Glob")
    expect(frame).toContain("glob path must be an existing directory")
  } finally {
    ui.renderer.destroy()
  }
})
