/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { grep } from "../src/tools/grep/index.js"

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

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
  renderer,
)
