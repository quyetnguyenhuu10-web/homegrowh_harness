import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { expandReadToolRows } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"

test("tool calls change display labels in place while source paths and results remain verbatim", () => {
  const previous = getLocale()
  const path = "D:\\workspace\\docs\\README.md"
  const rawResult = JSON.stringify({ status: "ok", message: "Không dịch nội dung kết quả", value: 17 })
  try {
    setLocale("vi")
    const viRead = renderToStaticMarkup(renderTool("read", { path }))
    const viMcp = renderToStaticMarkup(renderTool("mcp",
      { mcpName: "github.find_issue", rawResult }))
    const viTool = renderToStaticMarkup(renderTool("summary", { status: "running" }))
    expect(viRead).toContain('read-tool__path" title="D:\\workspace\\docs\\README.md">README.md</span>')
    expect(viRead).toContain('read-tool__name">Đọc</span>')
    expect(viRead).toContain(path)
    expect(viMcp).toContain("Đã gọi MCP")
    expect(viMcp).toContain("github.find_issue")
    expect(viTool).toContain("Đang nén ngữ cảnh")

    setLocale("en")
    const enRead = renderToStaticMarkup(renderTool("read", { path }))
    const enMcp = renderToStaticMarkup(renderTool("mcp",
      { mcpName: "github.find_issue", rawResult }))
    const enTool = renderToStaticMarkup(renderTool("summary", { status: "running" }))
    expect(enRead).toContain('read-tool__path')
    expect(enRead).toContain('read-tool__name">Read</span>')
    expect(enRead).toContain(path)
    expect(enMcp).toContain("Used MCP")
    expect(enMcp).toContain("github.find_issue")
    expect(enTool).toContain("Compressing context")
    // The raw result envelope belongs to native Session, not to localization.
    expect(rawResult).toBe(JSON.stringify({ status: "ok",
      message: "Không dịch nội dung kết quả", value: 17 }))
    expect(enMcp).not.toContain("Không dịch nội dung kết quả")
  } finally { setLocale(previous) }
})

test("Summary has distinct visible running, completed and failed states", () => {
  const previous = getLocale()
  try {
    setLocale("vi")
    const running = renderToStaticMarkup(renderTool("summary", { status: "running", seconds: 7 }))
    const finished = renderToStaticMarkup(renderTool("summary", { status: "completed", seconds: 9 }))
    const failed = renderToStaticMarkup(renderTool("summary", { status: "failed", seconds: 9 }))
    expect(running).toContain('data-status="running"')
    expect(running).toContain("Đang nén ngữ cảnh (7s)")
    expect(finished).toContain('data-status="finish"')
    expect(finished).toContain("Đã nén ngữ cảnh (9s)")
    expect(failed).toContain('data-status="failed"')
    expect(failed).toContain("Nén ngữ cảnh thất bại (9s)")
  } finally { setLocale(previous) }
})

test("nested native Cancel and terminal result labels follow selected language", () => {
  const previous = getLocale()
  try {
    setLocale("vi")
    const stopped = renderToStaticMarkup(renderTool("cancel", { status: "completed" }))
    const terminal = renderToStaticMarkup(renderTool("TerminalKill",
      { action: "kill", arguments: { terminalId: "terminal-1" },
        result: { terminalId: "terminal-1", killed: true }, success: true }))
    expect(stopped).toContain("Phiên đã dừng")
    expect(terminal).toContain("Dừng terminal")
    setLocale("en")
    expect(renderToStaticMarkup(renderTool("cancel", { status: "completed" })))
      .toContain("Session stopped")
    expect(renderToStaticMarkup(renderTool("TerminalKill",
      { action: "kill", arguments: { terminalId: "terminal-1" },
        result: { terminalId: "terminal-1", killed: true }, success: true })))
      .toContain("Kill terminal")
  } finally { setLocale(previous) }
})

test("read renderer localizes directory listing and requested file line range", () => {
  const previous = getLocale()
  const folder = "D:\\workspace\\docs"
  const folderOutput = `<path>${folder}</path>\n<type>directory</type>\n<entries>README.md</entries>`
  const fileOutput = `<path>${folder}</path>\n<type>file</type>\n<content>1: text</content>`
  try {
    for (const locale of ["vi", "en"] as const) {
      setLocale(locale)
      const directory = renderToStaticMarkup(renderTool("read", {
        filePath: folder, offset: 8, limit: 20, output: folderOutput,
      }))
      expect(directory).toContain(locale === "vi" ? 'read-tool__name">Liệt kê thư mục</span>' : 'read-tool__name">List directory</span>')
      expect(directory).toContain(`title="${folder}">docs</span>`)
      expect(directory).not.toContain(`>${folder}</span>`)
      expect(directory).toContain('data-tool-icon="book-open-3"')
      expect(directory).not.toContain('read-tool__range')
      expect(directory).not.toContain("offset:")
      expect(directory).not.toContain("limit:")
      expect(directory).not.toContain("bắt đầu:")
      expect(directory).not.toContain("giới hạn:")

      const trailingSeparator = renderToStaticMarkup(renderTool("read", {
        filePath: "D:\\workspace\\docs\\", offset: 2, limit: 5,
      }))
      expect(trailingSeparator).not.toContain("read-tool__range")
      expect(trailingSeparator).toContain(locale === "vi" ? 'read-tool__name">Liệt kê thư mục</span>' : 'read-tool__name">List directory</span>')
      expect(trailingSeparator).toContain('title="D:\\workspace\\docs\\">docs</span>')

      // A file may be extensionless; the result marker outranks the path shape.
      const file = renderToStaticMarkup(renderTool("read", {
        filePath: folder, offset: 8, limit: 20, output: fileOutput,
      }))
      expect(file).toContain(locale === "vi" ? 'read-tool__name">Đọc</span>' : 'read-tool__name">Read</span>')
      expect(file).toContain(locale === "vi"
        ? 'class="read-tool__range">dòng 8-27</span>'
        : 'class="read-tool__range">lines 8-27</span>')
      expect(file).toContain('data-tool-icon="book-open-3"')
      expect(file).not.toContain("(L8-L28)")
      expect(file).not.toContain("bắt đầu:")
      expect(file).not.toContain("giới hạn:")
      expect(file).not.toContain("offset:")
      expect(file).not.toContain("limit:")
    }
  } finally { setLocale(previous) }
})

test("mixed read batch keeps its file range, directory label and filenames separate", () => {
  const previous = getLocale()
  const directory = "D:\\workspace\\docs"
  const file = "D:\\workspace\\docs\\README"
  try {
    setLocale("vi")
    const html = renderToStaticMarkup(renderTool("read", {
      reads: [{ filePath: directory, offset: 1, limit: 100 },
        { filePath: file, offset: 4, limit: 9 }],
      results: [
        { filePath: directory, ok: true, output: `<path>${directory}</path>\n<type>directory</type>\n<entries>README</entries>` },
        { filePath: file, ok: true, output: `<path>${file}</path>\n<type>file</type>\n<content>README</content>` },
      ],
    }))
    expect(html.match(/class="tool-subject read-tool__path"/g)).toHaveLength(2)
    expect(html).toContain('read-tool__name">Liệt kê thư mục</span>')
    expect(html).toContain('read-tool__name">Đọc</span>')
    expect(html).toContain('class="read-tool__range">dòng 4-12</span>')
    expect(html).not.toContain("(L4-L13)")
    expect(html).not.toContain("(L1-L101)")
    // ChatContainer expands batched reads into separate rows. The native
    // per-entry type marker must survive that renderer-only split.
    const expanded = expandReadToolRows([{ type: "tool", name: "read", id: "mixed-read",
      payload: {
        reads: [{ filePath: directory, offset: 1, limit: 100 },
          { filePath: file, offset: 4, limit: 9 }],
        results: [
          { filePath: directory, ok: true, output: `<path>${directory}</path>\n<type>directory</type>\n<entries>README</entries>` },
          { filePath: file, ok: true, output: `<path>${file}</path>\n<type>file</type>\n<content>README</content>` },
        ],
      },
    }])
    expect(expanded).toHaveLength(2)
    const actual = expanded.map(item => item.type === "tool"
      ? renderToStaticMarkup(renderTool(item.name, item.payload)) : "")
    expect(actual[0]).toContain('data-tool-icon="book-open-3"')
    expect(actual[0]).not.toContain("read-tool__range")
    expect(actual[1]).toContain('data-tool-icon="book-open-3"')
    expect(actual[1]).toContain('class="read-tool__range">dòng 4-12</span>')
    expect(actual[1]).not.toContain("(L4-L13)")
  } finally { setLocale(previous) }
})

test("terminal and shell duration labels include command in both languages", () => {
  const previous = getLocale()
  try {
    for (const [locale, running, completed] of [
      ["vi", "Đang chạy lệnh trong 3s", "Đã chạy lệnh trong 3s"],
      ["en", "Running command for 3s", "Ran command for 3s"],
    ] as const) {
      setLocale(locale)
      for (const status of ["running", "completed"] as const) {
        const expected = status === "running" ? running : completed
        const shell = renderToStaticMarkup(renderTool("shell", {
          command: "echo test", seconds: 3, status,
        }))
        const terminal = renderToStaticMarkup(renderTool("TerminalRun", {
          action: "run", arguments: { command: "echo test" },
          result: { status }, success: true, seconds: 3, status,
        }))
        expect(shell).toContain(expected)
        expect(terminal).toContain(expected)
      }
    }
  } finally { setLocale(previous) }
})
