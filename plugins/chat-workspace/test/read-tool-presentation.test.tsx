import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { resolveVscodeIconsTreeIcon } from "../../../package/file-explorer-icons/vscodeIcons.js"
import { ToolFileIconContext } from "../../../package/chat-ui-react/src/presentation/tools/file_icon.shared_leaf.js"

test("read keeps file icon and ellipsizable filename before pinned line metadata", () => {
  const fullPath = "D:\\workspace\\deep\\project\\very-long-filename.tsx"
  const html = renderToStaticMarkup(renderTool("read", {
    filePath: fullPath, offset: 18, limit: 22,
  }))
  expect(html).toContain(`title="${fullPath}">very-long-filename.tsx</span>`)
  expect(html).toContain('data-tool-icon="book-open-3"')
  expect(html).toContain("tool-file-icon")
  expect(html.indexOf('data-tool-icon="book-open-3"')).toBeLessThan(html.indexOf('read-tool__name'))
  expect(html.indexOf('read-tool__name')).toBeLessThan(html.indexOf('class="tool-file-icon"'))
  expect(html.indexOf('class="tool-file-icon"')).toBeLessThan(html.indexOf('read-tool__path'))
  expect(html).not.toContain(`>${fullPath}</span>`)
  expect(html).toContain('class="tool-title read-tool__name"')
  expect(html).toContain('read-tool__name">Đọc</span>')
  expect(html).toContain('class="read-tool__range">dòng 18-39</span>')
  expect(html.indexOf('read-tool__path')).toBeLessThan(html.indexOf('read-tool__range'))
  expect(html).not.toContain("(L18-L40)")

  const folder = renderToStaticMarkup(renderTool("read", {
    path: "D:\\workspace\\docs", offset: 1, limit: 100,
    output: "<path>D:\\workspace\\docs</path>\n<type>directory</type>\n<entries></entries>",
  }))
  expect(folder).toContain('title="D:\\workspace\\docs">docs</span>')
  expect(folder).toContain('data-tool-icon="book-open-3"')
  expect(folder).toContain('read-tool__name">Liệt kê thư mục</span>')
  expect(folder).not.toContain('Đọc dòng')
  expect(folder).not.toContain("read-tool__range")

  const unix = renderToStaticMarkup(renderTool("read", {
    path: "/repo/src/without.extension", offset: 100, limit: 20,
  }))
  expect(unix).toContain('title="/repo/src/without.extension">without.extension</span>')
  expect(unix).toContain('read-tool__name">Đọc</span>')
  expect(unix).toContain('class="read-tool__range">dòng 100-119</span>')
  expect(unix).not.toContain("(L100-L120)")

  const defaultStart = renderToStaticMarkup(renderTool("read", {
    path: "src/index.ts", limit: 4,
  }))
  expect(defaultStart).toContain('class="read-tool__range">dòng 1-4</span>')

  const unspecifiedRange = renderToStaticMarkup(renderTool("read", {
    path: "src/index.ts", offset: 7,
  }))
  expect(unspecifiedRange).toContain('read-tool__name">Đọc</span>')
  expect(unspecifiedRange).not.toContain('class="read-tool__range"')

  for (const limit of [0, -1, Number.MAX_SAFE_INTEGER]) {
    const invalid = renderToStaticMarkup(renderTool("read", {
      path: "src/index.ts", offset: 3, limit,
    }))
    expect(invalid).toContain('read-tool__name">Đọc</span>')
    expect(invalid).not.toContain('class="read-tool__range"')
  }
})

test("read metadata follows the filename naturally; long filenames alone truncate", () => {
  const css = readFileSync(join(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/tools/styles.css"), "utf8")
  const heading = css.match(/\.hh-chat-container \.read-tool__heading\s*\{([^}]+)\}/)?.[1] ?? ""
  const path = css.match(/\.hh-chat-container \.read-tool__heading \.read-tool__path\s*\{([^}]+)\}/)?.[1] ?? ""
  const range = css.match(/\.hh-chat-container \.read-tool__range\s*\{([^}]+)\}/)?.[1] ?? ""
  expect(heading).toContain("flex-wrap: nowrap")
  expect(heading).toContain("min-width: 0")
  expect(heading).toContain("flex: 0 1 auto")
  expect(heading).toContain("width: fit-content")
  expect(heading).not.toMatch(/^\s*width:\s*100%;/m)
  expect(path).toContain("flex: 0 1 auto")
  expect(path).not.toContain("flex: 1 1 auto")
  expect(path).toContain("min-width: 0")
  expect(path).toContain("overflow: hidden")
  expect(path).toContain("text-overflow: ellipsis")
  expect(path).toContain("white-space: nowrap")
  expect(range).toContain("flex: 0 0 auto")
  expect(range).toContain("white-space: nowrap")
  const fullPath = "D:\\workspace\\" + "very-long-file-name-".repeat(20) + ".ts"
  const html = renderToStaticMarkup(renderTool("read", {filePath:fullPath, offset:5, limit:96}))
  expect(html).toContain(`title="${fullPath}"`)
  expect(html).toContain('class="read-tool__range">dòng 5-100</span>')
})

test("read and edit use automatic original-color VS Code icons without grayscale or hover switching", () => {
  const checked: Array<[string, boolean, boolean]> = []
  const resolve = (name: string, directory: boolean, expanded: boolean) => {
    checked.push([name, directory, expanded])
    return resolveVscodeIconsTreeIcon(name, directory, expanded)
  }
  const read = renderToStaticMarkup(createElement(ToolFileIconContext.Provider, { value: resolve },
    renderTool("read", { path: "project/src/App.tsx" })))
  const edit = renderToStaticMarkup(createElement(ToolFileIconContext.Provider, { value: resolve },
    renderTool("edit_file", { path: "src/settings.json", oldContent: "x", newContent: "y" })))
  const folder = renderToStaticMarkup(createElement(ToolFileIconContext.Provider, { value: resolve },
    renderTool("read", { path: "D:\\project\\assets\\" })))
  expect(checked).toEqual([
    ["App.tsx", false, false], ["settings.json", false, false], ["assets", true, false],
  ])
  for (const html of [read, edit, folder]) {
    expect(html).toContain("tool-file-icon__original")
    expect(html).not.toContain("tool-file-icon__monochrome")
    expect(html).toContain("data:image/svg+xml")
  }
  expect(read).toContain('class="tool-title read-tool__name"')
  expect(read).toContain('read-tool__name">Đọc</span>')
  expect(folder).toContain('read-tool__name">Liệt kê thư mục</span>')
  expect(edit).toContain('class="tool-title edit-tool__name"')
  expect(read).toContain('data-tool-icon="book-open-3"')
  expect(edit).toContain('data-tool-icon="pencil-animated"')
  expect(edit.indexOf('data-tool-icon="pencil-animated"')).toBeLessThan(edit.indexOf('edit-tool__name'))
  expect(edit.indexOf('edit-tool__name')).toBeLessThan(edit.indexOf('class="tool-file-icon"'))
  expect(edit.indexOf('class="tool-file-icon"')).toBeLessThan(edit.indexOf('edit-tool__path'))
  expect(resolveVscodeIconsTreeIcon("App.tsx", false, false))
    .not.toBe(resolveVscodeIconsTreeIcon("settings.json", false, false))
  const css = readFileSync(join(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/tools/styles.css"), "utf8")
  expect(css).not.toContain(".tool-file-icon__monochrome")
  expect(css).toContain(".tool-file-icon__original")
  expect(css).not.toContain(".tool-header:hover .tool-file-icon__original")
})
