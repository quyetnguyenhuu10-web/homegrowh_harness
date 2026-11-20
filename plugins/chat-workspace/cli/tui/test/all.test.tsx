/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { edit } from "../src/tools/edit/index.js"
import { glob } from "../src/tools/glob/index.js"
import { grep } from "../src/tools/grep/index.js"
import { read } from "../src/tools/read/index.js"
import { shell } from "../src/tools/shell/index.js"
import { todoWriteSidebar, todoWriteTool, type TodoTask } from "../src/tools/todo_write/index.js"
import { web } from "../src/tools/web/index.js"
import { write } from "../src/tools/write/index.js"
import { thinking } from "../src/status_response/thinking.js"

// Headless regression: never bind the test runner's real stdin.
test("all fixture renders and releases its owned renderer", async () => {
  const fixtureDir = await mkdtemp(join(tmpdir(), "hh-tui-all-very-long-workspace-"))
  const editFixturePath = join(fixtureDir, "edit-fixture.ts")
  await Bun.write(editFixturePath, [
    "const before = true",
    "const value = 1",
    "const after = true",
    "void before; void value; void after",
    "",
  ].join("\n"))

  const writeContent = Array.from(
    { length: 18 },
    (_, index) => index === 2
      ? `line ${index + 1} ${"very-long-content-".repeat(8)}`
      : `line ${index + 1}`,
  ).join("\n")

  const todoTasks: TodoTask[] = [
    { content: "Create todo tool row", status: "completed", priority: "high" },
    { content: "Render todo sidebar", status: "in_progress", priority: "high" },
    { content: "Wire todo state into host", status: "pending", priority: "medium" },
    { content: "Discard obsolete todo", status: "cancelled", priority: "low" },
  ]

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
        {thinking(
          "Inspect the current request state, preserve the reasoning snapshot, and prepare the response without changing domain state.",
          7,
        )}

        {edit(
          "const value = 1\n",
          `const value = 2\nconst longValue = "${"edit-horizontal-scroll-".repeat(8)}"\n`,
          editFixturePath,
          true,
          2,
          1,
          "",
        )}

        {write(
          writeContent,
          "D:/homegrowh_harness/plugins/tui/src/tools/write/very-long-file-name.tsx",
          true,
        )}

        {glob(
          "**/*.tsx",
          "D:/homegrowh_harness/plugins/tui",
          true,
          {
            title: "D:/homegrowh_harness/plugins/tui",
            metadata: { count: 5, truncated: false },
            output: [
              "D:/homegrowh_harness/plugins/tui/src/tools/edit/index.tsx",
              "D:/homegrowh_harness/plugins/tui/src/tools/write/index.tsx",
              "D:/homegrowh_harness/plugins/tui/src/tools/glob/index.tsx",
              "D:/homegrowh_harness/plugins/tui/src/tools/grep/index.tsx",
              "D:/homegrowh_harness/plugins/tui/src/tools/web/index.tsx",
            ].join("\n"),
          },
        )}

        {grep(
          "WebFetch",
          "D:/homegrowh_harness/plugins/tui",
          ["*.tsx", "*.ts"],
          true,
          {
            title: "WebFetch",
            metadata: { matches: 3, truncated: false },
            output: "grep output intentionally hidden by the UI",
          },
        )}

        {read(
          "D:/homegrowh_harness/plugins/tui/src/tools/read/index.tsx",
          1,
          2000,
          [
            "<path>D:/homegrowh_harness/plugins/tui/src/tools/read/index.tsx</path>",
            "<type>file</type>",
            "<content>",
            "1: /** @jsxImportSource @opentui/solid */",
            "2:",
            "3: import type { MouseEvent, ScrollBoxRenderable } from \"@opentui/core\"",
            "4: const veryLongLine = \"read-horizontal-scroll-read-horizontal-scroll-read-horizontal-scroll-read-horizontal-scroll\"",
            "5: export function read() {}",
            "",
            "(End of file - total 5 lines)",
            "</content>",
          ].join("\n"),
          true,
        )}

        {read(
          "D:/homegrowh_harness/plugins/tui/src/tools",
          1,
          2000,
          [
            "<path>D:/homegrowh_harness/plugins/tui/src/tools</path>",
            "<type>directory</type>",
            "<entries>",
            "edit/",
            "glob/",
            "grep/",
            "read/",
            "web/",
            "write/",
            "",
            "(6 entries)",
            "</entries>",
          ].join("\n"),
          true,
        )}

        {shell(
          "Get-ChildItem plugins/tui/src/tools",
          "edit\nglob\ngrep\nread\nshell\nsummary\ntodo_write\nweb\nwrite",
          "List TUI tools",
        )}

        {todoWriteTool(todoTasks, true)}

        <box width={36} paddingLeft={5}>
          {todoWriteSidebar(todoTasks)}
        </box>

        {web(
          "search",
          "OpenTUI terminal UI",
          true,
          {
            action: "search",
            query: "OpenTUI terminal UI",
            engine: "auto",
            engines: ["duckduckgo", "bing"],
            results: [
              {
                title: "OpenTUI",
                url: "https://opentui.com/",
                snippet: "A TypeScript library for building terminal user interfaces.",
                engine: "duckduckgo",
              },
              {
                title: "anomalyco/opentui",
                url: "https://github.com/anomalyco/opentui",
                snippet: "The OpenTUI repository, examples, documentation, and source code.",
                engine: "bing",
              },
            ],
          },
          "",
        )}

        {web(
          "fetch",
          "https://opentui.com/",
          true,
          {
            action: "fetch",
            url: "https://opentui.com/",
            finalUrl: "https://opentui.com/docs/",
            title: "OpenTUI Documentation",
            mime: "text/html",
            bytes: 24_832,
            format: "markdown",
            content: Array.from(
              { length: 24 },
              (_, index) => `Fetch content line ${index + 1}: OpenTUI terminal UI documentation example.`,
            ).join("\n"),
            links: [
              { text: "GitHub", url: "https://github.com/anomalyco/opentui" },
              { text: "Examples", url: "https://opentui.com/docs/examples" },
            ],
          },
          "",
        )}
      </scrollbox>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Thinking for 7s")
    expect(frame).toContain("Edit")
    expect(frame).toContain("Write")
  } finally {
    ui.renderer.destroy()
    await rm(fixtureDir, { recursive: true, force: true })
  }
})
