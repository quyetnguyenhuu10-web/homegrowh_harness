import { afterAll, beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { isValidElement, type ReactNode } from "react"
import { toolFixtures } from "../demo/tool-fixtures.js"
import { renderTool, type RenderToolName } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { formatTerminalManagerText } from "../../../package/chat-ui-react/src/presentation/tools/terminal/render_manager.js"
import { computerUseTool } from "../../../package/chat-ui-react/src/presentation/tools/computer_use/render_computer_use.js"
import { formatMcpJson } from "../../../package/chat-ui-react/src/presentation/tools/mcp/render_mcp.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const toolRows = toolFixtures.filter((item): item is Extract<ChatRenderItem, { type: "tool" }> => item.type === "tool")
// This legacy gallery explicitly asserts the English renderer contract.
// Vietnamese labels are covered in the dedicated locale-switch test.
const previousLocale = getLocale()
beforeAll(() => setLocale("en"))
afterAll(() => setLocale(previousLocale))
const tuiToolNames: readonly RenderToolName[] = [
  "cancel", "read", "shell", "write", "edit", "glob", "grep", "web", "todo_write",
  "summary", "Shell", "Terminal", "TerminalRun", "TerminalWrite", "TerminalManager",
  "TerminalKill", "edit_file", "webfetch", "todowrite",
  "ComputerRegisterSession", "ComputerCancelSession", "ComputerScanWindows",
  "ComputerMovePoint", "ComputerLeftClickElement", "ComputerScreenshotWindow",
]

test("each tool has its own API, dispatched through renderTool(name, payload)", () => {
  expect(toolRows.length).toBeGreaterThanOrEqual(20)
  for (const item of toolRows) {
    const html = renderToStaticMarkup(renderTool(item.name, item.payload))
    expect(html).toContain("tool-row")
    if (item.name === "read" || item.name === "edit" || item.name === "edit_file") {
      expect(html).toContain("tool-file-icon")
    } else {
      expect(html).toContain("tool-title")
    }
    expect(html).not.toContain("Invalid ")
  }
})

test("write batch shows one disclosure for each successful path, including repeated paths", () => {
  const writes = [
    { filePath: "src/a.ts", content: "first\nline" },
    { filePath: "src/b.ts", content: "missing" },
    { filePath: "src/a.ts", content: "second" },
  ]
  const pending = renderToStaticMarkup(renderTool("write", { writes }))
  expect(pending.match(/class="tool-row write-tool"/g)).toHaveLength(3)
  expect(pending.match(/aria-expanded="false"/g)).toHaveLength(3)
  const html = renderToStaticMarkup(renderTool("write", {
    writes, success: false, successfulWrites: [
      { index: 0, result: { filePath: "src/a.ts", ok: true } },
      { index: 2, result: { filePath: "src/a.ts", ok: true } },
    ],
  }))
  expect(html).not.toContain("Invalid Write payload")
  expect(html.match(/class="tool-row write-tool"/g)).toHaveLength(3)
  expect(html.match(/src\/a.ts/g)?.length).toBeGreaterThanOrEqual(2)
  expect(html).toContain("src/b.ts")
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2)
  const allFailed = renderToStaticMarkup(renderTool("write", { writes, success: false }))
  expect(allFailed).not.toContain('aria-expanded="false"')
  const fullyCompleted = renderToStaticMarkup(renderTool("write", {
    writes, success: true, results: [
      { filePath: "src/a.ts", ok: true },
      { filePath: "src/b.ts", ok: false },
      { filePath: "src/a.ts", ok: true },
    ],
  }))
  expect(fullyCompleted.match(/aria-expanded="false"/g)).toHaveLength(2)
})

test("edit_file displays every edit from a single batch, including repeated paths", () => {
  const html = renderToStaticMarkup(renderTool("edit_file", {
    edits: [
      { path: "src/a.ts", oldContent: "one", newContent: "two" },
      { path: "src/a.ts", oldContent: "two", newContent: "three" },
      { path: "src/b.ts", oldContent: "foo", newContent: "bar" },
    ],
    results: [
      { path: "src/a.ts", ok: true }, { path: "src/a.ts", ok: true },
      { path: "src/b.ts", ok: false },
    ], success: false,
  }))
  expect(html).not.toContain("Invalid Edit payload")
  expect(html.match(/class="tool-row edit-tool"/g)).toHaveLength(3)
  expect(html.match(/src\/a.ts/g)?.length).toBeGreaterThanOrEqual(2)
  expect(html).toContain("src/b.ts")
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2)
})

test("edit_file only enables successful diff disclosures after a partial native failure", () => {
  const edits = [
    { path: "src/a.ts", oldContent: "one", newContent: "two" },
    { path: "src/b.ts", oldContent: "not-present", newContent: "bad" },
    { path: "src/a.ts", oldContent: "two", newContent: "three" },
  ]
  const html = renderToStaticMarkup(renderTool("edit_file", {
    edits, success: false,
    successfulEdits: [
      { index: 0, result: { path: "src/a.ts", ok: true } },
      { index: 2, result: { path: "src/a.ts", ok: true } },
    ],
  }))
  expect(html.match(/class="tool-row edit-tool"/g)).toHaveLength(3)
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2)
  expect(html).toContain("src/b.ts")
  const failed = renderToStaticMarkup(renderTool("edit_file", { edits, success: false }))
  expect(failed.match(/aria-expanded="false"/g)).toBeNull()
})

test("read and edit_file render result failureMessage without a separate failed lifecycle", () => {
  const readError = renderToStaticMarkup(renderTool("read", {
    path: "src/denied.ts", success: false, failureMessage: "Read denied",
  }))
  expect(readError).toContain('class="tool-result-error">Read denied</div>')
  expect(readError).not.toContain('data-status="failed"')
  const editError = renderToStaticMarkup(renderTool("edit_file", {
    edits: [{ path: "src/missing.ts", oldContent: "before", newContent: "after" }],
    success: false, failureMessage: "Edit rejected",
  }))
  expect(editError).toContain('class="tool-result-error">Edit rejected</div>')
  expect(editError).not.toContain('aria-expanded="false"')
  expect(editError).not.toContain('data-status="failed"')
  const partial = renderToStaticMarkup(renderTool("edit_file", {
    edits: [{ path: "src/a.ts", oldContent: "one", newContent: "two" },
      { path: "src/b.ts", oldContent: "before", newContent: "after" }],
    success: false, failureMessage: "Batch edit failed",
    successfulEdits: [{ index: 0, result: { path: "src/a.ts", ok: true } }],
  }))
  expect(partial.match(/class="tool-result-error"/g)).toHaveLength(1)
  expect(partial.match(/aria-expanded="false"/g)).toHaveLength(1)
})

test("MCP tool renders English running/completed labels and keeps JSON in disclosure", () => {
  const running = renderToStaticMarkup(renderTool("mcp",
    { mcpName: "GitHub", rawResult: null }, undefined, "running"))
  expect(running).toContain("Using MCP")
  expect(running).toContain("GitHub")
  expect(running).toContain("mcp-tool__chevron")
  expect(running).toContain('aria-expanded="false"')
  const completed = renderToStaticMarkup(renderTool("mcp",
    { mcpName: "GitHub", rawResult: '{"ok":true,"value":{"issues":[{"id":12}]}}' },
    undefined, "completed"))
  expect(completed).toContain("Used MCP")
  expect(completed).not.toContain("Using MCP")
  expect(completed).toContain('aria-expanded="false"')
})

test("MCP result bubble formats the original JSON with four-space indentation", () => {
  const raw = '{"ok":true,"value":{"issues":[{"id":12}]},"error":null}'
  const formatted = formatMcpJson(raw)
  expect(formatted).toContain('\n    "value": {\n        "issues": [\n            {\n                "id": 12')
  expect(JSON.parse(formatted)).toEqual(JSON.parse(raw))
  expect(formatMcpJson("not valid JSON")).toBe("not valid JSON")
})

test("UI tool catalog includes every supported name and Terminal actions", () => {
  const fixtureNames = new Set(toolRows.map((item) => item.name))
  for (const name of tuiToolNames) {
    expect(fixtureNames.has(name)).toBe(true)
  }
  for (const action of ["run", "write", "manager", "kill"]) {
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
  expect(toolRows.some((item) => item.name === "TerminalManager" && !item.payload.success)).toBe(true)
})

test("independent tool renderers retain distinct output semantics", () => {
  const outputOf = (id: string) => {
    const item = toolRows.find((entry) => entry.id === id)
    if (!item) throw new Error("Fixture missing: " + id)
    return renderToStaticMarkup(renderTool(item.name, item.payload))
  }
  expect(outputOf("demo-read")).toContain('class="tool-subject read-tool__path"')
  expect(outputOf("demo-view-image")).toContain("View image")
  expect(outputOf("demo-view-image")).toContain('alt="Demo mountain landscape"')
  expect(outputOf("demo-read")).toContain("tool_renderer.tsx")
  expect(outputOf("demo-read")).not.toContain("export function renderTool")
  expect(outputOf("demo-write")).toContain('class="tool-title write-tool__name">Write')
  expect(outputOf("demo-write")).toContain('class="write-tool__added" aria-label="2 lines written">+2')
  expect(outputOf("demo-edit")).toContain('data-tool-icon="pencil-animated"')
  expect(outputOf("demo-edit")).toContain('class="edit-tool__path"')
  expect(outputOf("demo-edit")).toContain('class="edit-tool__added">+1')
  expect(outputOf("demo-edit")).toContain('class="edit-tool__removed">-1')
  expect(outputOf("demo-edit")).toContain("edit-tool__chevron")
  expect(outputOf("demo-terminal-run")).toContain('class="tool-title shell-tool__name">Ran command for 1.7s</span>')
  expect(outputOf("demo-terminal-run")).toContain("bun --version")
  expect(outputOf("demo-terminal-write")).toContain("bun test")
  expect(outputOf("demo-terminal-manager")).toContain("Manager terminal")
  expect(outputOf("demo-terminal-manager")).toContain("term-demo-01")
  expect(outputOf("demo-terminal-failed")).toContain("Manager terminal")
  expect(outputOf("demo-terminal-failed")).not.toContain("Terminal not found")
  expect(outputOf("demo-read-failed")).toContain('class="tool-subject read-tool__path"')
  expect(outputOf("demo-read-failed")).not.toContain("Read failed")
  expect(outputOf("demo-todo")).toContain("Updated the to-do list")
  expect(outputOf("demo-summary-running")).toContain("Compressing context")
})

test("Computer Use actions keep Bibata cursor while screenshot uses the eye icon", () => {
  const samples = [
    ["ComputerRegisterSession", "Registered computer use"],
    ["ComputerCancelSession", "Ended computer use session"],
    ["ComputerScanWindows", "Listed active windows"],
    ["ComputerScreenshotWindow", "Observe computer"],
    ["ComputerGetWindow", "Inspected window"],
    ["ComputerListElements", "Listed UI elements"],
  ] as const
  const display = (html: string, title: string, screenshot = false) => {
    expect(html).toContain(`class="tool-title">${title}</span>`)
    expect(html).toContain('data-tool-icon="custom"')
    expect(html).toContain(screenshot ? 'class="computer-use-eye"' : 'class="computer-use-cursor"')
    expect(html).not.toContain("tool-preview")
  }
  for (const [name, title] of samples) {
    const row = toolRows.find((item) => item.name === name)
    if (row) display(renderToStaticMarkup(renderTool(row.name, row.payload)), title,
      name === "ComputerScreenshotWindow")
  }
  const actions = [
    "Move", "LeftClick", "RightClick", "DoubleClick", "Scroll",
    "TypeText", "PressKey", "Drag",
  ] as const
  const labels = [
    "Move", "Left Click", "Right Click", "Double Click", "Scroll",
    "Type Text", "Press Key", "Drag",
  ] as const
  for (const [index, action] of actions.entries()) {
    for (const kind of ["Point", "Element"] as const) {
      const name = `Computer${action}${kind}` as import("../../../package/chat-ui-react/src/presentation/tool_renderer.types.js").ComputerActionToolName
      const html = renderToStaticMarkup(renderTool(name, {
        window: "1234", target: "Demo", action: action.toLowerCase(), success: true,
      }))
      display(html, `Using computer with ${labels[index]}`)
      expect(html).not.toContain("Point")
      expect(html).not.toContain("Element")
      expect(html).not.toContain("tool-disclosure")
    }
  }
})

test("Observe computer opens a real screenshot supplied through image.src", () => {
  const css = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/computer_use/styles.css"), "utf8")
  expect(css).toContain('mask: url("./scan-eye.svg") center / contain no-repeat;')
  expect(css).toMatch(/\.tool-row:has\(:is\(\.computer-use-cursor, \.computer-use-eye\)\) \.tool-heading\s*\{\s*flex: 0 1 auto;/)
  expect(css).toMatch(/\.tool-row:has\(:is\(\.computer-use-cursor, \.computer-use-eye\)\) \.tool-disclosure\s*\{\s*margin-left: 0;/)
  const eyeSvg = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/computer_use/scan-eye.svg"), "utf8")
  expect(eyeSvg).toContain('viewBox="0 0 24 24"')
  const observationStyle = css.match(/\.hh-chat-container \.computer-use-observation \{([^}]*)\}/)?.[1]
  expect(observationStyle).toContain("padding: 8px 0 0")
  expect(observationStyle).toContain("width: 100%")
  expect(observationStyle).not.toContain("place-items: center")
  const payload = {
    window: "1234", success: true,
    image: { mime: "image/png", width: 1440, height: 900, src: "./computer-observation.png" },
  }
  const html = renderToStaticMarkup(renderTool("ComputerScreenshotWindow", payload))
  expect(html).toContain('class="tool-title">Observe computer</span>')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain("tool-disclosure")
  expect(html).not.toContain("<img")
  const component = computerUseTool("ComputerScreenshotWindow", payload)
  if (!isValidElement<{ children: ReactNode }>(component)) throw new Error("Missing observation component")
  const expandedContent = renderToStaticMarkup(component.props.children)
  expect(expandedContent).toContain('<img src="./computer-observation.png"')
  expect(expandedContent).toContain('width="1440" height="900"')
  const unsafe = computerUseTool("ComputerScreenshotWindow", {
    ...payload, image: { ...payload.image, src: "javascript:alert(1)" },
  })
  if (!isValidElement<{ children: ReactNode }>(unsafe)) throw new Error("Missing observation component")
  expect(renderToStaticMarkup(unsafe.props.children)).not.toContain("<img")
})

test("Todo displays a single update line without a preview or disclosure", () => {
  for (const name of ["todo_write", "todowrite"] as const) {
    const html = renderToStaticMarkup(renderTool(name, {
      todos: [{ content: "Private task text", status: "in_progress", priority: "high" }],
      success: true,
    }))
    expect(html).toContain('data-tool-icon="list-todo"')
    expect(html).toContain('class="tool-title">Updated the to-do list</span>')
    for (const hidden of ["Private task text", "tool-preview", "tool-expanded",
      "tool-disclosure", "tool-outcome", "tool-todos", "tool-task-progress"]) {
      expect(html).not.toContain(hidden)
    }
  }
})

test("View image keeps its disclosure and preview while accepting the shared tool lifecycle", () => {
  const imageRow = toolRows.find(item => item.id === "demo-view-image")
  if (!imageRow) throw new Error("Missing view_image fixture")
  const html = renderToStaticMarkup(renderTool(imageRow.name, imageRow.payload))
  expect(html).toContain('class="tool-row view-image-tool tone-neutral" data-expanded="true"')
  expect(html).toContain('aria-expanded="true"')
  expect(html).toContain('data-tool-icon="image"')
  expect(html).toContain('class="tool-title">View image</span>')
  expect(html).toContain('<span class="tool-heading__primary"><span class="tool-title">View image</span></span>')
  expect(html).toContain("view-image-tool__chevron is-open")
  expect(html).toContain('class="view-image-tool__image"')
  expect(html).toContain('src="data:image/png;base64,')
  expect(html).toContain('alt="Demo mountain landscape"')
  for (const absent of ["asset_id", "mime_type", "size_bytes", "tool-outcome", "tool-failure",
    "data-tool-status", "tool-preview__path"]) {
    expect(html).not.toContain(absent)
  }
  const running = renderToStaticMarkup(renderTool("view_image", imageRow.payload, undefined, "running"))
  expect(running).toContain('class="tool-row view-image-tool tone-running"')
  expect(running).toContain('<span class="tool-heading__primary"><span class="tool-title">View image</span></span>')
  expect(running).toContain('class="view-image-tool__image"')
  const completed = renderToStaticMarkup(renderTool("view_image", imageRow.payload, undefined, "completed"))
  expect(completed).toContain('class="tool-row view-image-tool tone-neutral"')
  const http = renderToStaticMarkup(renderTool("view_image", {
    requestedImages: [{ url: "https://example.com/photo.png" }],
    images: [{ src: "https://example.com/photo.png" }],
  }))
  expect(http).toContain('src="https://example.com/photo.png"')
  expect(http).toContain('alt="https://example.com/photo.png"')
  const batch = renderToStaticMarkup(renderTool("view_image", {
    requestedImages: Array.from({ length: 6 }, (_, n) => ({ path: `${n}.png` })),
    images: Array.from({ length: 6 }, (_, n) => ({ src: `https://example.com/${n}.png` })),
  }))
  expect((batch.match(/class="view-image-tool__image"/g) ?? []).length).toBe(6)
  const gridCss = readFileSync(join(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/tools/view_image/styles.css"), "utf8")
  expect(gridCss).toContain("grid-template-columns: repeat(5,")
  const unresolved = renderToStaticMarkup(renderTool("view_image", {
    requestedImages: [{ path: "D:\\private\\photo.png" }], success: true,
  }))
  expect(unresolved).not.toContain("Image preview unavailable")
  expect(unresolved).not.toContain("<img")
  expect(unresolved).not.toContain("sha256:hash")
  const unsafe = renderToStaticMarkup(renderTool("view_image", {
    requestedImages: [{ url: "javascript:alert(1)" }], images: [{ src: "javascript:alert(1)" }],
  }))
  expect(unsafe).not.toContain("<img")
})

test("TerminalKill renders only Kill and its terminalId, without result metadata", () => {
  const id = "t-0123456789abcdef_p1234"
  const result = renderToStaticMarkup(renderTool("TerminalKill", {
    action: "kill", arguments: { terminalId: id },
    result: { terminalId: id, killed: true, logPath: "not-for-display" }, success: true,
  }))
  expect(result).toContain('data-tool-icon="square-x"')
  expect(result).toContain('class="tool-title">Kill terminal</span>')
  expect(result).toContain(`class="tool-subject">${id}</span>`)
  expect(result).not.toContain("Stop terminal")
  expect(result).not.toContain("Stopped")
  expect(result).not.toContain("Termination")
  expect(result).not.toContain("not-for-display")
  expect(result).not.toContain("tool-preview")
  expect(result).not.toContain("tool-disclosure")
})

test("Glob and Grep keep pattern, path and match count together with no preview rows", () => {
  const globItem = toolRows.find(item => item.id === "demo-glob")
  const grepItem = toolRows.find(item => item.id === "demo-grep")
  if (!globItem || !grepItem) throw new Error("Missing search tool fixtures")
  const globHtml = renderToStaticMarkup(renderTool(globItem.name, globItem.payload))
  const grepHtml = renderToStaticMarkup(renderTool(grepItem.name, grepItem.payload))
  expect(globHtml).toContain('class="tool-title">Glob</span>')
  expect(globHtml).toContain('class="tool-subject">**/*.tsx in plugins/ui/src (12 matches)</span>')
  expect(grepHtml).toContain('class="tool-title">Grep</span>')
  expect(grepHtml).toContain('class="tool-subject">ChatRenderBuffer in plugins/ui (4 matches)</span>')
  for (const html of [globHtml, grepHtml]) {
    expect(html).not.toContain("tool-preview")
    expect(html).not.toContain("tool-outcome")
    expect(html).not.toContain("tool-expanded")
    expect(html).not.toContain("tool-disclosure")
    expect(html).not.toContain("tool-code-panel")
  }
  expect(globHtml).not.toContain("chat_container/index.tsx")
  expect(grepHtml).not.toContain("src/chat_container/types.ts:40")
  const empty = renderToStaticMarkup(renderTool("glob", {
    pattern: "*.md", path: "", success: true, result: null,
  }))
  expect(empty).toContain('class="tool-subject">*.md in Workspace</span>')
  const failed = renderToStaticMarkup(renderTool("grep", {
    pattern: "needle", path: "src", include: [], success: false, result: null, failureMessage: "Access denied",
  }))
  expect(failed).toContain('class="tool-subject">needle in src</span>')
  expect(failed).not.toContain("Access denied")
})

test("Web Search shows its keyword between the action and trailing count", () => {
  const row = toolRows.find((item) => item.id === "demo-web-search")
  if (!row) throw new Error("Web search fixture missing")
  const html = renderToStaticMarkup(renderTool(row.name, row.payload))
  expect(html).toContain('class="tool-title">Search keyword</span>')
  expect(html).toContain('class="tool-subject web-search-tool__query"')
  expect(html).toContain('>MCP specification</span><span class="web-search-tool__count">found 2 results</span>')
  expect(html).not.toContain("Search the web</span>")
  expect(html).not.toContain('class="tool-outcome">2 results')
  expect(html).not.toContain("tool-disclosure")
  expect(html).not.toContain("tool-preview")
  expect(html).not.toContain("tool-expanded")
  expect(html).not.toContain("Model Context Protocol")
  expect(html).not.toContain("https://modelcontextprotocol.io")

  const empty = renderToStaticMarkup(renderTool("web", {
    action: "search", target: "fallback keyword", success: true,
    result: { action: "search", query: "", engine: "bing", engines: ["bing"], results: [] },
  }))
  expect(empty).toContain('class="tool-subject web-search-tool__query" title="fallback keyword">fallback keyword</span>')
  expect(empty).toContain('class="web-search-tool__count">found 0 results</span>')
})

test("Web Fetch shows only Read the web page and requested URL", () => {
  const row = toolRows.find((item) => item.id === "demo-web-fetch")
  if (!row) throw new Error("Web Fetch fixture missing")
  const html = renderToStaticMarkup(renderTool(row.name, row.payload))
  expect(html).toContain('class="tool-title">Read the web page</span>')
  expect(html).toContain('class="tool-subject web-fetch-tool__link"')
  expect(html).toContain('href="https://modelcontextprotocol.io/"')
  expect(html).toContain('target="_blank" rel="noopener noreferrer"')
  expect(html).toContain('>https://modelcontextprotocol.io</a>')
  expect(html).not.toContain("<button")
  for (const hidden of ["tool-disclosure", "tool-preview", "tool-expanded",
    "tool-outcome", "Protocol for connecting AI systems", "MCP</span>", "59 bytes"]) {
    expect(html).not.toContain(hidden)
  }
  const unsafe = renderToStaticMarkup(renderTool("webfetch", {
    action: "fetch", target: "javascript:alert(1)", result: null, success: false,
  }))
  expect(unsafe).not.toContain("<a ")
  expect(unsafe).toContain('class="tool-subject">javascript:alert(1)</span>')
})

test("Web Search and Web Fetch expose running and completed phases without replacing their heading", () => {
  const search = {
    action: "search" as const, target: "lifecycle regression", success: true, result: null,
  }
  const runningSearch = renderToStaticMarkup(renderTool("web", search, undefined, "running"))
  expect(runningSearch).toContain("Searching the web for")
  expect(runningSearch).toContain("lifecycle regression")
  expect(runningSearch).toContain("tone-running")
  expect(runningSearch).not.toContain('class="spinner"')
  expect(runningSearch).not.toContain('title="Running"')
  expect(runningSearch).not.toContain("Searched the web for")
  const completedSearch = renderToStaticMarkup(renderTool("web", search, undefined, "completed"))
  expect(completedSearch).toContain("Searched the web for")
  expect(completedSearch).not.toContain("tone-running")

  for (const name of ["web", "webfetch"] as const) {
    const fetch = {
      action: "fetch" as const, target: "https://example.com/page", success: true, result: null,
    }
    const running = renderToStaticMarkup(renderTool(name, fetch, undefined, "running"))
    expect(running).toContain("Reading the web page")
    expect(running).toContain("tone-running")
    expect(running).not.toContain('class="spinner"')
    expect(running).not.toContain('title="Running"')
    expect(running).toContain('href="https://example.com/page"')
    const completed = renderToStaticMarkup(renderTool(name, fetch, undefined, "completed"))
    expect(completed).toContain("Read the web page")
    expect(completed).not.toContain("tone-running")
    expect(completed).not.toContain('title="Running"')
  }
})

test("Edit preserves its tool icon, filename icon, basename, counts, chevron and disclosure-only diff", () => {
  const editItem = toolRows.find((entry) => entry.id === "demo-edit")!
  const html = renderToStaticMarkup(renderTool(editItem.name, editItem.payload))
  expect(html).toContain('class="tool-row edit-tool"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('class="edit-tool__path" title="src/example.ts">example.ts')
  expect(html).toContain('data-tool-icon="pencil-animated"')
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
  expect(failed).toContain('class="tool-row write-tool"')
  expect(failed).not.toContain("write-tool__added")
  expect(failed).not.toContain("Access denied")
  expect(failed).not.toContain("Failed")
  expect(failed).not.toContain("aria-expanded")
  expect(failed).not.toContain(">one</code>")
  const empty = renderToStaticMarkup(renderTool("write", {
    path: "src/empty.ts", content: "", success: true,
  }))
  expect(empty).toContain('aria-label="0 lines written">+0')
})

test("every tool uses its own visible md_ai-style symbol, including aliases and running states", () => {
  const expectedIcons: Record<string, string> = {
    read: "book-open-3",
    write: "file-plus-2",
    edit: "pencil-animated",
    edit_file: "pencil-animated",
    shell: "square-terminal",
    Shell: "square-terminal",
    glob: "search",
    grep: "search",
    view_image: "image",
    web: "globe",
    webfetch: "globe",
    todo_write: "list-todo",
    todowrite: "list-todo",
    summary: "layers-3",
    TerminalRun: "square-terminal",
    TerminalWrite: "square-terminal",
    TerminalManager: "scroll-text",
    TerminalKill: "square-x",
    Terminal: "scroll-text",
  }
  for (const item of toolRows) {
    const html = renderToStaticMarkup(renderTool(item.name, item.payload))
    if (item.name === "cancel") {
      expect(html).toContain('class="execute-reason-branch session-control-branch cancel-tool"')
      expect(html).not.toContain('data-tool-icon=')
      continue
    }
    if (item.name.startsWith("Computer")) {
      expect(html).toContain('data-tool-icon="custom"')
      expect(html).toContain(item.name === "ComputerScreenshotWindow"
        ? 'class="computer-use-eye"' : 'class="computer-use-cursor"')
      continue
    }
    expect(html).toContain(`data-tool-icon="${expectedIcons[item.name]}"`)
    expect(html).toContain("tool-indicator")
    expect(html).toContain("<svg")
  }
  const error = toolRows.find((item) => item.id === "demo-terminal-failed")!
  const errorHtml = renderToStaticMarkup(renderTool(error.name, error.payload))
  expect(errorHtml).toContain('data-tool-icon="scroll-text"')
  expect(errorHtml).toContain('class="tool-row shell-tool terminal-manager"')
  expect(errorHtml).not.toContain("Terminal not found")
  const running = toolRows.find((item) => item.id === "demo-summary-running")!
  const runningHtml = renderToStaticMarkup(renderTool(running.name, running.payload))
  expect(runningHtml).toContain('data-tool-icon="layers-3"')
  expect(runningHtml).toContain('title="Running"')
})

test("Read shows only basename and file icon; full path is only in the tooltip", () => {
  const tool = toolRows.find((row) => row.id === "demo-read")!
  const html = renderToStaticMarkup(renderTool(tool.name, tool.payload))
  expect(html).toContain("read-tool__path")
  expect(html).toContain("tool_renderer.tsx")
  expect(html).not.toContain("start:")
  expect(html).not.toContain("(L0-L120)")
  expect(html).not.toContain("offset:")
  expect(html).not.toContain("limit:")
  expect(html).toContain('class="tool-heading read-tool__heading"')
  expect(html).not.toContain("chevron")
  expect(html).not.toContain("aria-expanded")
  expect(html).not.toContain("export function renderTool")
  expect(html).not.toContain("tool-expanded")
  expect(html).not.toContain("tool-preview")
  const supplied = renderToStaticMarkup(renderTool("read", {
    path: "src/current.ts", start: 5, offset: 100, limit: 20,
    status: "failed", success: false, failureMessage: "Access denied", output: "secret",
  }))
  expect(supplied).toContain('data-tool-icon="book-open-3"')
  expect(supplied).toContain('class="tool-subject read-tool__path" title="src/current.ts">current.ts</span>')
  expect(supplied).not.toContain("start:")
  expect(supplied).not.toContain("(L100-L120)")
  expect(supplied).not.toContain("offset:")
  expect(supplied).not.toContain("limit:")
  expect(supplied).toContain('class="tool-heading read-tool__heading"')
  expect(supplied).not.toContain("chevron")
  expect(supplied).not.toContain('data-status="failed"')
  expect(supplied).not.toContain("Read failed")
  expect(supplied).toContain('class="tool-result-error">Access denied</div>')
  expect(supplied).not.toContain("secret")
  const onlyStart = renderToStaticMarkup(renderTool("read", { start: 0 }))
  expect(onlyStart).not.toContain("start:")
  expect(onlyStart).not.toContain("read-tool__range")
  expect(onlyStart).not.toContain("offset:")
  expect(onlyStart).not.toContain("limit:")
  expect(onlyStart).not.toContain("(no path)")
  const onlyOffset = renderToStaticMarkup(renderTool("read", { offset: -2 }))
  expect(onlyOffset).not.toContain("(L-2)")
  expect(onlyOffset).not.toContain("start:")
  expect(onlyOffset).not.toContain("limit:")
  const onlyLimit = renderToStaticMarkup(renderTool("read", { limit: 0 }))
  expect(onlyLimit).not.toContain("(L1-L1)")
  expect(onlyLimit).not.toContain("offset:")
  const onlyPath = renderToStaticMarkup(renderTool("read", { path: "missing.ts" }))
  expect(onlyPath).toContain("missing.ts")
  expect(onlyPath).not.toContain("start:")
  expect(onlyPath).not.toContain("offset:")
  expect(onlyPath).not.toContain("limit:")
  const both = renderToStaticMarkup(renderTool("read", { path: "C:\\\\very\\\\long\\\\name-that-wraps-naturally.ts", offset: 1, limit: 2 }))
  expect(both).toContain("title=\"C:\\\\very\\\\long\\\\name-that-wraps-naturally.ts\"")
  expect(both).toContain(">name-that-wraps-naturally.ts</span>")
  expect(both).not.toContain("(L1-L3)")
  expect(both).not.toContain(">C:\\\\very")
  const empty = renderToStaticMarkup(renderTool("read", {}))
  expect(empty).toContain('read-tool__path')
  expect(empty).not.toContain("Invalid Read")
})

test("each tool surfaces real result information without requiring expansion", () => {
  const outputOf = (id: string) => {
    const item = toolRows.find((row) => row.id === id)!
    return renderToStaticMarkup(renderTool(item.name, item.payload))
  }
  expect(outputOf("demo-glob")).toContain("**/*.tsx in plugins/ui/src (12 matches)")
  expect(outputOf("demo-grep")).toContain("ChatRenderBuffer in plugins/ui (4 matches)")
  expect(outputOf("demo-web-search")).toContain("MCP specification (found 2 results)")
  expect(outputOf("demo-web-search")).not.toContain("tool-preview")
  expect(outputOf("demo-web-fetch")).toContain("Read the web page")
  expect(outputOf("demo-shell")).toContain('shell-tool__name">Ran command</span>')
  expect(outputOf("demo-shell")).toContain("bun test")
  expect(outputOf("demo-shell")).toContain('aria-expanded="false"')
  expect(outputOf("demo-shell")).not.toContain("0 fail")
  expect(outputOf("demo-terminal-manager")).toContain("Manager terminal")
  expect(outputOf("demo-summary")).toContain("Context compressed")
  expect(outputOf("demo-cancel")).toContain("Session stopped")
  expect(outputOf("demo-cancel-failed")).toContain("Session stopped")
  expect(outputOf("demo-read-failed")).toContain('read-tool__path')
  expect(outputOf("demo-read-failed")).toContain('class="tool-result-error">Access denied</div>')
})

test("Cancel is a timeline status with an icon and no divider or disclosure", () => {
  const running = renderToStaticMarkup(renderTool("cancel", { status: "running" }))
  const completed = renderToStaticMarkup(renderTool("cancel", { status: "completed" }))
  expect(running).toContain('class="execute-reason-branch session-control-branch cancel-tool" data-status="running"')
  expect(running).toContain('class="execute-reason-label session-control-label" role="status" aria-live="polite"')
  expect(running).toContain("Stopping session")
  expect(completed).toContain('data-status="completed"')
  expect(completed).toContain("Session stopped")
  expect(completed).not.toContain("Stopping session")
  for (const html of [running, completed]) {
    expect(html).not.toContain("chevron")
    expect(html).not.toContain("tool-preview")
    expect(html).not.toContain("<hr")
    expect(html).not.toContain("---------")
  }
  const css = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/cancel/styles.css"), "utf8")
  expect(css).not.toContain(".cancel-tool__line")
  expect(css).not.toContain("border-top")
  const toolCss = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/styles.css"), "utf8")
  expect(toolCss).toContain(".chat-thinking__title, .cancel-tool__text")
  expect(toolCss).toContain("animation: tool-heading-sweep var(--tool-sweep-pass) linear infinite")
  expect(css).not.toContain("cancel-text-scan")
  expect(css).not.toContain('.cancel-tool[data-status="completed"] .cancel-tool__text')
})

test("Shell matches Terminal command/duration header and never displays description", () => {
  const item = toolRows.find((row) => row.id === "demo-shell")!
  const html = renderToStaticMarkup(renderTool(item.name, item.payload))
  expect(html).toContain('class="tool-row shell-tool"')
  expect(html).toContain('class="tool-title shell-tool__name">Ran command</span>')
  expect(html).toContain('class="shell-tool__detail" title="bun test">bun test</span>')
  expect(html).toContain("shell-tool__chevron")
  expect(html).not.toContain("shell-tool__bubble")
  expect(html).not.toContain("Run UI tests")
  expect(html).not.toContain("0 fail")
  const running = renderToStaticMarkup(renderTool("Shell", {
    command: "bun test --watch", status: "running", seconds: 4,
  }))
  expect(running).toContain('class="tool-title shell-tool__name">Running command for 4s</span>')
  expect(running).toContain('class="shell-tool__detail" title="bun test --watch">bun test --watch</span>')
  expect(running).not.toContain("description")
  const completed = renderToStaticMarkup(renderTool("shell", {
    command: "bun test", output: "4 pass", seconds: 6, status: "completed",
    description: "Legacy description not displayed",
  }))
  expect(completed).toContain('class="tool-title shell-tool__name">Ran command for 6s</span>')
  expect(completed).not.toContain("Legacy description not displayed")
  const finished = renderToStaticMarkup(renderTool("shell", {
    command: "bad command", status: "completed", seconds: 2,
  }))
  expect(finished).toContain('class="tool-title shell-tool__name">Ran command for 2s</span>')
  expect(finished).not.toContain("Run failed")
})

test("TerminalRun uses a single ellipsized Ran command row and accepts elapsed seconds", () => {
  const fixture = toolRows.find((item) => item.id === "demo-terminal-run")!
  const html = renderToStaticMarkup(renderTool(fixture.name, fixture.payload))
  expect(html).toContain('class="tool-row shell-tool terminal-run-tool"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('class="tool-title shell-tool__name">Ran command for 1.7s</span>')
  expect(html).toContain('class="shell-tool__detail"')
  expect(html).toContain('class="shell-tool__chevron"')
  expect(html).toContain("bun test plugins/ui/test/render-tool.test.tsx")
  expect(html).not.toContain("Start terminal")
  expect(html).not.toContain("running</span>")
  expect(html).not.toContain("shell-tool__bubble")
  expect(html).toContain("Ran command for 1.7s")
  expect(html).not.toContain("10 pass")

  const withoutSeconds = renderToStaticMarkup(renderTool("TerminalRun", {
    action: "run", arguments: { command: "pwd" }, result: { output: "workspace" }, success: true,
  }))
  expect(withoutSeconds).toContain('class="tool-title shell-tool__name">Ran command</span>')
  expect(withoutSeconds).not.toContain("undefined")
  const failed = renderToStaticMarkup(renderTool("TerminalRun", {
    action: "run", arguments: { command: "bad-command" }, result: null,
    success: false, failureMessage: "Access denied", seconds: 0.2,
  }))
  expect(failed).toContain("Ran command for 0.2s")
  expect(failed).toContain('class="tool-row shell-tool terminal-run-tool"')
  expect(failed).not.toContain("Access denied")
})

test("TerminalWrite shares TerminalRun's collapsible command and result bubble", () => {
  const fixture = toolRows.find((item) => item.id === "demo-terminal-write")!
  const html = renderToStaticMarkup(renderTool(fixture.name, fixture.payload))
  expect(html).toContain('class="tool-row shell-tool terminal-run-tool"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('data-tool-icon="square-terminal"')
  expect(html).toContain('class="tool-title shell-tool__name">Ran command for 2.4s</span>')
  expect(html).toContain('class="shell-tool__detail" title="bun test">bun test</span>')
  expect(html).toContain("shell-tool__chevron")
  expect(html).not.toContain("shell-tool__bubble")
  expect(html).not.toContain("Send to terminal")
  expect(html).not.toContain("Ctrl+C before input")

  const noResult = renderToStaticMarkup(renderTool("TerminalWrite", {
    action: "write", arguments: { command: "echo ok", terminalId: "t1" }, result: null, success: true,
  }))
  expect(noResult).toContain('class="tool-title shell-tool__name">Ran command</span>')
  const failed = renderToStaticMarkup(renderTool("TerminalWrite", {
    action: "write", arguments: { command: "bad-command" }, result: null,
    success: false, failureMessage: "Access denied",
  }))
  expect(failed).toContain('class="tool-row shell-tool terminal-run-tool"')
  expect(failed).not.toContain("Run failed")
  expect(failed).not.toContain("Access denied")
})

test("TerminalManager uses a dedicated collapsible Shell-style row, not JSON", () => {
  const fixture = toolRows.find(item => item.id === "demo-terminal-manager")!
  const html = renderToStaticMarkup(renderTool(fixture.name, fixture.payload))
  expect(html).toContain('class="tool-row shell-tool terminal-manager"')
  expect(html).toContain('class="tool-title shell-tool__name">Manager terminal</span>')
  expect(html).toContain('class="shell-tool__detail" title="term-demo-01">term-demo-01</span>')
  expect(html).toContain('data-tool-icon="scroll-text"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('shell-tool__chevron')
  expect(html).not.toContain("shell-tool__bubble")
  expect(html).not.toContain("000001")
  expect(html).not.toContain('{"commandId"')
  const content = formatTerminalManagerText([
    { commandId: "000001", command: "npm install", status: "completed", finishReason: null,
      logPath: "D:/logs/000001.log" },
    { commandId: "000002", command: "npm run dev", status: "running", finishReason: null,
      logPath: "D:/logs/000002.log" },
    { commandId: "000003", command: "npm run build", status: "completed", finishReason: "Ctrl C",
      logPath: "D:/logs/000003.log" },
  ])
  expect(content).toContain("Command 000001 · completed\nnpm install\nFinish reason: null")
  expect(content).toContain("Command 000002 · running\nnpm run dev")
  expect(content).toContain("Command 000003 · completed\nnpm run build\nFinish reason: Ctrl C")
  expect(content).toContain("Log: D:/logs/000003.log")
  expect(content).not.toContain("{")
  expect(formatTerminalManagerText([{ commandId: "000004", command: "npm test", status: "failed",
    exitCode: 9, finishReason: null, logPath: "D:/logs/000004.log" }]))
    .toContain("Command 000004 · failed\nnpm test\nExit code: 9\n")
  expect(formatTerminalManagerText([])).toBe("No commands")
  const all = renderToStaticMarkup(renderTool("TerminalManager", {
    action: "manager", arguments: {},
    result: { terminalIds: ["term-a-12345678", "term-b-12345678"], commands: [
      { terminalId: "term-a-12345678", commandId: "000001", command: "echo A",
        status: "completed", exitCode: 0, finishReason: null, logPath: "D:/logs/a/000001.log" },
      { terminalId: "term-b-12345678", commandId: "000001", command: "echo B",
        status: "running", exitCode: null, finishReason: null, logPath: "D:/logs/b/000001.log" },
    ] }, success: true,
  }))
  expect(all).toContain("term-a-12345678, term-b-12345678")
  expect(formatTerminalManagerText([
    { terminalId: "term-a-12345678", commandId: "000001", command: "echo A",
      status: "completed", finishReason: null, logPath: "D:/a" },
    { terminalId: "term-b-12345678", commandId: "000001", command: "echo B",
      status: "running", finishReason: null, logPath: "D:/b" },
  ])).toContain("Terminal: term-b-12345678\nCommand 000001 · running")
  expect(renderToStaticMarkup(renderTool("TerminalManager", {
    action: "manager", arguments: {}, result: { terminalIds: [], commands: [] }, success: true,
  }))).toContain("All terminals")
  const failed = renderToStaticMarkup(renderTool("TerminalManager", {
    action: "manager", arguments: { terminalId: "term-missing" },
    result: null, success: false, failureMessage: "Terminal not found",
  }))
  expect(failed).toContain("Manager terminal")
  expect(failed).not.toContain("Terminal not found")
})

test("other tool-result failures never create a failure row, banner, or text in tool UI", () => {
  const message = "Sensitive execution error"
  const variants = [
    renderTool("write", { path: "src/file.ts", content: "data", success: false, failureMessage: message }),
    renderTool("glob", {
      pattern: "*.ts", path: "src", result: null, success: false, failureMessage: message,
    }),
    renderTool("grep", {
      pattern: "secret", path: "src", include: [], result: null, success: false, failureMessage: message,
    }),
    renderTool("web", {
      action: "search", target: "docs", result: null, success: false, failureMessage: message,
    }),
    renderTool("webfetch", {
      action: "fetch", target: "https://example.com", result: null, success: false, failureMessage: message,
    }),
    renderTool("TerminalRun", {
      action: "run", arguments: { command: "echo test" }, result: null, success: false,
      failureMessage: message, seconds: 3, status: "completed",
    }),
    renderTool("TerminalWrite", {
      action: "write", arguments: { command: "echo test" }, result: null, success: false, failureMessage: message,
    }),
    renderTool("TerminalManager", {
      action: "manager", arguments: { terminalId: "terminal-1" }, result: null,
      success: false, failureMessage: message,
    }),
    renderTool("ComputerMovePoint", {
      action: "move", window: "1", target: "2,2", success: false,
      failureMessage: message, error: { message },
    }),
    renderTool("ComputerScreenshotWindow", {
      window: "1", image: null, success: false, failureMessage: message, error: { message },
    }),
    renderTool("todowrite", { todos: [], success: false, failureMessage: message }),
  ]
  for (const variant of variants) {
    const html = renderToStaticMarkup(variant)
    expect(html).not.toContain(message)
    expect(html).not.toContain("tone-failed")
    expect(html).not.toContain("tool-failure")
    expect(html).not.toContain("Run failed")
    expect(html).not.toContain("Failed")
    expect(html).not.toContain("write-tool__added")
    expect(html).not.toContain("edit-tool__stats")
  }
})
