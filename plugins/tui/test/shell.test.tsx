/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { shell } from "../src/tools/shell/index.js"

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
      {shell("pwd", "D:\\homegrowh_harness\n", "Show working directory")}

      {shell(
        "Get-ChildItem -Recurse | Where-Object { $_.Name -like '*.tsx' } | Select-Object -First 50 -ExpandProperty FullName",
        Array.from({ length: 20 }, (_, index) =>
          `file-${String(index + 1).padStart(2, "0")}.ts ${index === 2 ? "long-output-".repeat(15) : "ok"}`,
        ).join("\n"),
        "List TSX files",
      )}

      {shell("echo first\necho second", "first\nsecond", "Print two lines")}

      {shell("echo ignored > /dev/null", "", "Suppress output")}

      {shell("exit 17", "Process exited with code 17", "Exit with failure")}

      {shell(
        "npm test",
        "\x1b[32mPASS\x1b[0m basic checks\n\x1b[31mFAIL\x1b[0m one test\n\x1b[38;5;214mWARNING\x1b[0m dependency deprecated\n\x1b[38;2;90;190;255mTRUECOLOR\x1b[0m sample",
        "Show ANSI-colored output",
      )}
    </scrollbox>
  ),
  renderer,
)
