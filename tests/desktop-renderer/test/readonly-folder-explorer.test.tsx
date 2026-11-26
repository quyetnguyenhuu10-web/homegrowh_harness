import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ReadonlyFolderPicker, flatten, updateNode } from
  "../../../package/chat-ui-react/src/presentation/chat_container/readonly_folder_explorer.js"
import { resolveVscodeIconsTreeIcon } from "../../../package/file-explorer-icons/vscodeIcons.js"
import { toggleReadOnlyFolder } from "../../../package/chat-ui-react/src/presentation/chat_container/readonly_folder_selection.js"

test("read-only picker keeps selected directories on the left and the lazy explorer on the right", () => {
  const selected = ["D:\\repo\\src", "D:\\samples"]
  const html = renderToStaticMarkup(<ReadonlyFolderPicker initialRoot="D:\\repo" selected={selected}
    listDirectory={async () => []} onToggle={() => undefined}/>)
  expect(html).toContain("readonly-folder-layout__selected")
  expect(html).toContain("readonly-folder-layout__browse")
  expect(html.indexOf("readonly-folder-layout__selected")).toBeLessThan(html.indexOf("readonly-folder-layout__browse"))
  expect(html).toContain("D:\\repo\\src")
  expect(html).toContain("D:\\samples")
  expect(html).toContain("Thư mục đã chọn")
  expect(html).toContain("Explorer")
  expect(html).toContain("readonly-explorer__tree")
  expect(html).not.toContain("readonly-explorer__toolbar")
  expect(html).not.toContain("Đường dẫn duyệt thư mục")
  expect(html).not.toContain("Lên thư mục cha")
  const firstSelectedRow = html.slice(html.indexOf('readonly-folder-layout__entry'))
  expect(firstSelectedRow.indexOf('readonly-folder-layout__remove')).toBeLessThan(firstSelectedRow.indexOf("<img"))
  expect(firstSelectedRow).toContain('<circle cx="12" cy="12" r="9"')
  expect(firstSelectedRow).toContain('<path d="M8 12h8"')
  expect(html).toContain("data:image/svg+xml")
  expect(resolveVscodeIconsTreeIcon("src", true, false)).toStartWith("data:image/svg+xml")
})

test("SDK uses independent fallback icons and allows the caller to supply the original VS Code theme", () => {
  const directory = "D:\\repo\\src"
  const props = { initialRoot: "D:\\repo", selected: [directory],
    listDirectory: async () => [], onToggle: () => undefined }
  const standalone = renderToStaticMarkup(<ReadonlyFolderPicker {...props}/>)
  const branded = renderToStaticMarkup(<ReadonlyFolderPicker {...props}
    resolveFileIcon={resolveVscodeIconsTreeIcon}/>)
  const original = resolveVscodeIconsTreeIcon("src", true, false)
  expect(branded).toContain(original)
  expect(standalone).toContain("data:image/svg+xml")
  expect(standalone).not.toContain(original)
})

test("checking or unchecking a folder updates only that folder and keeps existing order", () => {
  expect(toggleReadOnlyFolder(["D:\\a", "D:\\b"], "D:\\c")).toEqual(["D:\\a", "D:\\b", "D:\\c"])
  expect(toggleReadOnlyFolder(["D:\\a", "D:\\b"], "d:\\A")).toEqual(["D:\\b"])
})

test("closed folders do not materialize descendants; expanding is per-directory", () => {
  const tree = [{ name: "repo", path: "D:\\repo", type: "directory" as const, open: true, children: [
    { name: "src", path: "D:\\repo\\src", type: "directory" as const, open: true, children: [
      { name: "nested", path: "D:\\repo\\src\\nested", type: "directory" as const },
    ] },
  ] }]
  expect(flatten(tree).map(row => row.node.name)).toEqual(["repo", "src", "nested"])
  const collapsed = updateNode(tree, "D:\\repo\\src", node => ({
    ...node, open: false, loaded: false, children: [],
  }))
  expect(flatten(collapsed).map(row => row.node.name)).toEqual(["repo", "src"])
  expect(flatten(tree).map(row => row.node.name)).toEqual(["repo", "src", "nested"])
  expect(updateNode(tree, "D:\\missing", node => node)).toEqual(tree)
})
