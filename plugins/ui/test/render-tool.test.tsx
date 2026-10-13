import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { toolFixtures } from "../demo/tool-fixtures.js"
import { renderTool, type RenderToolName } from "../src/tool_renderer.js"
import type { ChatRenderItem } from "../src/chat_container/types.js"

const toolRows = toolFixtures.filter((item): item is Extract<ChatRenderItem, { type: "tool" }> => item.type === "tool")
const tuiToolNames: readonly RenderToolName[] = [
  "cancel", "read", "shell", "write", "edit", "glob", "grep", "web", "todo_write",
  "summary", "Shell", "Terminal", "TerminalRun", "TerminalWrite", "TerminalRead",
  "TerminalStatus", "TerminalResize", "TerminalKill", "edit_file", "webfetch", "todowrite",
]

test("each tool has its own API, dispatched through renderTool(name, payload)", () => {
  expect(toolRows.length).toBeGreaterThanOrEqual(20)
  for (const item of toolRows) {
    const html = renderToStaticMarkup(renderTool(item.name, item.payload))
    expect(html).toContain("tool-row")
    expect(html).toContain("tool-title")
    expect(html).not.toContain("Invalid ")
  }
})

test("UI tool catalog includes every TUI name and all six Terminal actions", () => {
  const fixtureNames = new Set(toolRows.map((item) => item.name))
  for (const name of tuiToolNames) {
    expect(fixtureNames.has(name)).toBe(true)
  }
  for (const action of ["run", "write", "read", "status", "resize", "kill"]) {
    expect(toolRows.some((item) => item.type === "tool" && item.name.startsWith("Terminal") &&
      item.payload.action === action)).toBe(true)
  }
})

test("all tools are part of one multi-turn conversation, not a flat tool gallery", () => {
  expect(toolFixtures[0]?.type).toBe("user")
  expect(toolFixtures.at(-1)?.type).toBe("reply")
  expect(toolFixtures.filter((item) => item.type === "user").length).toBeGreaterThanOrEqual(4)
  expect(toolFixtures.filter((item) => item.type === "thinking").length).toBeGreaterThanOrEqual(3)
  expect(toolFixtures.filter((item) => item.type === "reply").length).toBeGreaterThanOrEqual(4)
  const ids = toolFixtures.map((item) => item.id)
  expect(new Set(ids).size).toBe(ids.length)
  // Each user turn gets a visible assistant outcome before the next user turn.
  const turns = toolFixtures.reduce<ChatRenderItem[][]>((result, item) => {
    if (item.type === "user") result.push([])
    result.at(-1)?.push(item)
    return result
  }, [])
  expect(turns.every((turn) => turn[0]?.type === "user" && turn.some((item) => item.type === "reply"))).toBe(true)
  expect(toolRows.some((item) => item.name === "read" && !item.payload.success)).toBe(true)
  expect(toolRows.some((item) => item.name === "TerminalRead" && !item.payload.success)).toBe(true)
})

test("independent tool renderers retain distinct output semantics", () => {
  const outputOf = (id: string) => {
    const item = toolRows.find((entry) => entry.id === id)
    if (!item) throw new Error("Fixture missing: " + id)
    return renderToStaticMarkup(renderTool(item.name, item.payload))
  }
  expect(outputOf("demo-read")).toContain("Read file")
  expect(outputOf("demo-read")).toContain("tool_renderer.tsx")
  expect(outputOf("demo-read")).toContain("export function renderTool")
  expect(outputOf("demo-write")).toContain('class="tool-title write-tool__name">Write')
  expect(outputOf("demo-write")).toContain('class="write-tool__added" aria-label="2 lines written">+2')
  expect(outputOf("demo-edit")).toContain('class="tool-title edit-tool__name">Edit')
  expect(outputOf("demo-edit")).toContain('class="edit-tool__path"')
  expect(outputOf("demo-edit")).toContain('class="edit-tool__added">+1')
  expect(outputOf("demo-edit")).toContain('class="edit-tool__removed">-1')
  expect(outputOf("demo-terminal-run")).toContain("Start terminal")
  expect(outputOf("demo-terminal-run")).toContain("bun --version")
  expect(outputOf("demo-terminal-write")).toContain("Ctrl+C")
  expect(outputOf("demo-terminal-read")).toContain("Terminal output")
  expect(outputOf("demo-terminal-read")).toContain("0 fail")
  expect(outputOf("demo-terminal-failed")).toContain("Terminal not found")
  expect(outputOf("demo-read-failed")).toContain("Access denied")
  expect(outputOf("demo-todo")).toContain("Current: Port individual renderers")
  expect(outputOf("demo-summary-running")).toContain("Compressing context")
})

test("Edit follows compact path +X -Y chevron header; diff is disclosure-only", () => {
  const editItem = toolRows.find((entry) => entry.id === "demo-edit")!
  const html = renderToStaticMarkup(renderTool(editItem.name, editItem.payload))
  expect(html).toContain('class="tool-row edit-tool"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('class="edit-tool__path" title="src/example.ts">src/example.ts')
  expect(html).toContain('class="edit-tool__added">+1')
  expect(html).toContain('class="edit-tool__removed">-1')
  expect(html).toContain("edit-tool__chevron")
  expect(html).not.toContain("edit-tool__bubble")
  expect(html).not.toContain("export const answer = 42")
  const alias = toolRows.find((entry) => entry.id === "demo-edit-alias")!
  expect(renderToStaticMarkup(renderTool(alias.name, alias.payload))).toContain("edit-tool__stats")
})

test("Write follows Edit: path +X chevron, no content until expanded", () => {
  const item = toolRows.find((entry) => entry.id === "demo-write")!
  const html = renderToStaticMarkup(renderTool(item.name, item.payload))
  expect(html).toContain('class="tool-row write-tool"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('class="write-tool__path" title="src/example.ts">src/example.ts')
  expect(html).toContain('class="write-tool__added" aria-label="2 lines written">+2')
  expect(html).toContain("write-tool__chevron")
  expect(html).not.toContain("write-tool__bubble")
  expect(html).not.toContain("export const answer")
  const failed = renderToStaticMarkup(renderTool("write", {
    path: "src/locked.ts", content: "one\n", success: false, failureMessage: "Access denied",
  }))
  expect(failed).toContain("write-tool__failed")
  expect(failed).toContain('aria-expanded="false"')
  expect(failed).not.toContain(">one</code>")
  const empty = renderToStaticMarkup(renderTool("write", {
    path: "src/empty.ts", content: "", success: true,
  }))
  expect(empty).toContain('aria-label="0 lines written">+0')
})

test("every tool uses its own visible md_ai-style symbol, including aliases and failed/running states", () => {
  const expectedIcons: Record<string, string> = {
    read: "custom",
    write: "file-plus-2",
    edit: "pencil",
    edit_file: "pencil",
    shell: "square-terminal",
    Shell: "square-terminal",
    glob: "radar",
    grep: "radar",
    web: "globe",
    webfetch: "globe",
    todo_write: "list-todo",
    todowrite: "list-todo",
    summary: "layers-3",
    cancel: "circle-stop",
    TerminalRun: "square-terminal",
    TerminalWrite: "keyboard",
    TerminalRead: "scroll-text",
    TerminalStatus: "activity",
    TerminalResize: "maximize",
    TerminalKill: "square-x",
    Terminal: "activity",
  }
  for (const item of toolRows) {
    const html = renderToStaticMarkup(renderTool(item.name, item.payload))
    expect(html).toContain(`data-tool-icon="${expectedIcons[item.name]}"`)
    expect(html).toContain("tool-indicator")
    if (item.name === "read") {
      expect(html).toContain("tool-read-book")
      expect(html).toContain("open-book")
    } else {
      expect(html).toContain("<svg")
    }
  }
  const error = toolRows.find((item) => item.id === "demo-terminal-failed")!
  const errorHtml = renderToStaticMarkup(renderTool(error.name, error.payload))
  expect(errorHtml).toContain('data-tool-icon="scroll-text"')
  expect(errorHtml).toContain('title="Failed"')
  const running = toolRows.find((item) => item.id === "demo-summary-running")!
  const runningHtml = renderToStaticMarkup(renderTool(running.name, running.payload))
  expect(runningHtml).toContain('data-tool-icon="layers-3"')
  expect(runningHtml).toContain('title="Running"')
})

test("read shows the relevant output first; technical details and full code are disclosure-only", () => {
  const tool = toolRows.find((row) => row.id === "demo-read")!
  const html = renderToStaticMarkup(renderTool(tool.name, tool.payload))
  expect(html).toContain("tool-preview__excerpt")
  expect(html).toContain("tool-preview__path")
  expect(html).toContain("5 lines")
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain('class="tool-code-panel')
  expect(html).not.toContain("offset =")
})

test("each tool surfaces real result information without requiring expansion", () => {
  const outputOf = (id: string) => {
    const item = toolRows.find((row) => row.id === id)!
    return renderToStaticMarkup(renderTool(item.name, item.payload))
  }
  expect(outputOf("demo-glob")).toContain("chat_container/index.tsx")
  expect(outputOf("demo-glob")).toContain("12 found")
  expect(outputOf("demo-grep")).toContain("src/chat_container/types.ts:40")
  expect(outputOf("demo-web-search")).toContain("Model Context Protocol")
  expect(outputOf("demo-web-search")).toContain("https://modelcontextprotocol.io")
  expect(outputOf("demo-web-fetch")).toContain("Protocol for connecting AI systems")
  expect(outputOf("demo-shell")).toContain("Shell")
  expect(outputOf("demo-shell")).toContain("bun test")
  expect(outputOf("demo-shell")).toContain('aria-expanded="false"')
  expect(outputOf("demo-shell")).not.toContain("0 fail")
  expect(outputOf("demo-terminal-status")).toContain("Exit 0")
  expect(outputOf("demo-terminal-resize")).toContain("100 × 40")
  expect(outputOf("demo-summary")).toContain("Context compressed")
  expect(outputOf("demo-cancel")).toContain("Session stopped")
  expect(outputOf("demo-cancel-failed")).toContain("Session already closed")
  expect(outputOf("demo-read-failed")).toContain("Read failed")
})

test("Shell has command in the collapsed header and hides its bubble until opened", () => {
  const item = toolRows.find((row) => row.id === "demo-shell")!
  const html = renderToStaticMarkup(renderTool(item.name, item.payload))
  expect(html).toContain('class="tool-row shell-tool"')
  expect(html).toContain('class="tool-title shell-tool__name">Shell</span>')
  expect(html).toContain('class="shell-tool__detail" title="bun test">bun test</span>')
  expect(html).toContain("shell-tool__chevron")
  expect(html).not.toContain("shell-tool__bubble")
  expect(html).not.toContain("Run UI tests")
  expect(html).not.toContain("0 fail")
})
