/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { glob } from "../src/tools/glob/index.js"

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
  renderer,
)
