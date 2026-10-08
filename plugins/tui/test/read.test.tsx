/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { read } from "../src/tools/read/index.js"

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

const fileOutput = [
  "<path>D:/homegrowh_harness/plugins/tui/src/tools/read/very-long-file-name.tsx</path>",
  "<type>file</type>",
  "<content>",
  ...Array.from(
    { length: 18 },
    (_, index) => `${index + 1}: ${index === 2 ? "very-long-content-".repeat(8) : `line ${index + 1}`}`,
  ),
  "",
  "(End of file - total 18 lines)",
  "</content>",
].join("\n")

const directoryOutput = [
  "<path>D:/homegrowh_harness/plugins</path>",
  "<type>directory</type>",
  "<entries>",
  "tui/",
  "session-api/",
  "database/",
  "provider/",
  "",
  "(4 entries)",
  "</entries>",
].join("\n")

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
      {read(
        "D:/homegrowh_harness/plugins/tui/src/tools/read/very-long-file-name.tsx",
        1,
        2000,
        fileOutput,
        true,
      )}

      {read(
        "D:/homegrowh_harness/plugins",
        1,
        2000,
        directoryOutput,
        true,
      )}

      {read(
        "D:/missing/file.ts",
        20,
        50,
        "",
        false,
        "read failed",
      )}
    </scrollbox>
  ),
  renderer,
)
