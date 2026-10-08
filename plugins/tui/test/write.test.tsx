/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { write } from "../src/tools/write/index.js"

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

const content = Array.from(
  { length: 18 },
  (_, index) => index === 2
    ? `line ${index + 1} ${"very-long-content-".repeat(8)}`
    : `line ${index + 1}`,
).join("\n")

await render(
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
  renderer,
)
