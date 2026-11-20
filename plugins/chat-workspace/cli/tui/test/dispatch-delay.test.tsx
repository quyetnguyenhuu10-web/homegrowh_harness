/** @jsxImportSource @opentui/solid */

import { type ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Show, createSignal } from "solid-js"

import { renderTool, thinking } from "../src/index.js"

// Headless regression: never bind the test runner's real stdin.
test("dispatch-delay fixture renders and releases its owned renderer", async () => {
  const fixtureDir = await mkdtemp(join(tmpdir(), "hh-tui-dispatch-"))
  const fixturePath = join(fixtureDir, "index.ts")
  await Bun.write(fixturePath, 'const mode = "fabric"\nconst enabled = true\n')
  const [stage, setStage] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined

  function showStage(next: number) {
    setStage(next)
    if (scroll) scroll.scrollTop = 0
  }

  const ui = await testRender(
    () => (
      <scrollbox
        ref={(value: ScrollBoxRenderable) => {
          scroll = value
        }}
        width="100%"
        height="100%"
        scrollX={false}
        scrollY={true}
        focusable={true}
        horizontalScrollbarOptions={{ visible: false }}
        contentOptions={{ flexDirection: "column" }}
      >
        {thinking(
          "Inspect the request, decide which tools are needed, then dispatch each structured payload to the TUI renderer.",
          2,
        )}

        <Show when={stage() >= 1}>
          {renderTool("read", {
            filePath: fixturePath,
            offset: 1,
            limit: 20,
            output: [
              "<path>D:/homegrowh_harness/plugins/tui/src/index.ts</path>",
              "<type>file</type>",
              "<content>",
              "1: import type { JSX } from \"@opentui/solid\"",
              "2:",
              "3: export function renderTool(toolName, payload) {",
              "4:   // fake delayed dispatcher demo",
              "5: }",
              "</content>",
            ].join("\n"),
            success: true,
          })}
        </Show>

        <Show when={stage() >= 2}>
          {renderTool("edit_file", {
            oldContent: "const mode = \"old\"\nconst enabled = false\n",
            newContent: "const mode = \"fabric\"\nconst enabled = true\n",
            path: fixturePath,
            success: true,
            startLine: 1,
            context: 1,
            failureMessage: "",
          })}
        </Show>

        <Show when={stage() >= 3}>
          {renderTool("grep", {
            pattern: "renderTool",
            path: "D:/homegrowh_harness/plugins/tui/src",
            include: ["*.ts", "*.tsx"],
            success: true,
            result: {
              title: "renderTool",
              metadata: { matches: 4, truncated: false },
              output: "fake grep output",
            },
          })}
        </Show>

        <Show when={stage() >= 4}>
          {renderTool("todowrite", {
            todos: [
              { content: "Render thinking", status: "completed", priority: "high" },
              { content: "Dispatch read payload", status: "completed", priority: "high" },
              { content: "Dispatch edit payload", status: "completed", priority: "medium" },
              { content: "Verify delayed tool rendering", status: "in_progress", priority: "medium" },
            ],
            success: true,
          })}
        </Show>
      </scrollbox>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Thinking for 2s")
    for (const [next, label] of [[1, "Read"], [2, "Edit"], [3, "Grep"], [4, "Update todos"]] as const) {
      showStage(next)
      await ui.renderOnce()
      await ui.renderOnce()
      expect(ui.captureCharFrame()).toContain(label)
    }
  } finally {
    ui.renderer.destroy()
    await rm(fixtureDir, { recursive: true, force: true })
  }
})
