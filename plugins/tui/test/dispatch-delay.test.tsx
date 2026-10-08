/** @jsxImportSource @opentui/solid */

import { createCliRenderer, type ScrollBoxRenderable } from "@opentui/core"
import { render } from "@opentui/solid"
import { Show, createSignal } from "solid-js"

import { renderTool, thinking } from "../src/index.js"

const STEP_DELAY_MS = 2_000

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: false,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

const [stage, setStage] = createSignal(0)
let scroll: ScrollBoxRenderable | undefined

function showStage(next: number) {
  setStage(next)
  setTimeout(() => {
    if (!scroll) return
    scroll.scrollTop = Math.max(0, scroll.scrollHeight - scroll.viewport.height)
  }, 50)
}

setTimeout(() => showStage(1), STEP_DELAY_MS)
setTimeout(() => showStage(2), STEP_DELAY_MS * 2)
setTimeout(() => showStage(3), STEP_DELAY_MS * 3)
setTimeout(() => showStage(4), STEP_DELAY_MS * 4)
setTimeout(() => renderer.destroy(), STEP_DELAY_MS * 6)

await render(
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
          filePath: "D:/homegrowh_harness/plugins/tui/src/index.ts",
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
          path: "D:/homegrowh_harness/plugins/tui/src/index.ts",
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
  renderer,
)
