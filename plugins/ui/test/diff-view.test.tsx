import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ToolWorkspaceContext, resolveToolFilePath, fileName } from "../src/tools/file_path.shared_leaf.js"
import { buildDiffRows, DiffBubble, formatDiffCopy } from "../src/tools/diff/diff_view.shared_leaf.js"
import { edit } from "../src/tools/edit/render_edit.js"
import { write } from "../src/tools/write/render_write.js"
import { createElement } from "react"

test("Edit displays every oldContent line red and every newContent line green, without matching", () => {
  const rows = buildDiffRows("same\nold\nsame\n", "same\nnew\nsame\n", 8)
  expect(rows.map((r) => [r.type, r.text])).toEqual([
    ["removed", "same"], ["removed", "old"], ["removed", "same"],
    ["added", "same"], ["added", "new"], ["added", "same"],
  ])
  expect(rows.filter((r) => r.type === "added").map((r) => r.newLine)).toEqual([8, 9, 10])
  expect(rows.filter((r) => r.type === "removed").map((r) => r.oldLine)).toEqual([8, 9, 10])
})

test("one edit pair renders as a continuous red-then-green block without any context or hunks", () => {
  const oldText = ["before", "old A", "middle", "other", "other 2", "old B", "after"].join("\n") + "\n"
  const newText = oldText.replace("old A", "new A").replace("old B", "new B")
  const rows = buildDiffRows(oldText, newText, 1)
  expect(rows.length).toBe(14)
  expect(rows.slice(0, 7).every((r) => r.type === "removed")).toBe(true)
  expect(rows.slice(7).every((r) => r.type === "added")).toBe(true)
  expect(rows.some((r) => (r as {type: string}).type === "context")).toBe(false)
  expect(buildDiffRows(newText, newText).length).toBe(14)
  expect(buildDiffRows("", "")).toEqual([])
  expect(buildDiffRows("", "one\ntwo\n").map((r) => r.type)).toEqual(["added", "added"])
})

test("copy formatting uses all new lines first (+), then all old lines (-)", () => {
  expect(formatDiffCopy("before 1\nbefore 2\n", "after 1\nafter 2\n")).toBe(
    "+ after 1\n+ after 2\n- before 1\n- before 2")
  expect(formatDiffCopy("", "create\nfile\n")).toBe("+ create\n+ file")
  expect(formatDiffCopy("", "")).toBe("")
})

test("hover title resolves relative paths with injected workspace and preserves absolute paths", () => {
  expect(resolveToolFilePath("src/example.ts", "D:\\homegrowh_harness")).toBe("D:/homegrowh_harness/src/example.ts")
  expect(resolveToolFilePath("C:\\absolute\\example.ts", "D:\\homegrowh_harness")).toBe("C:/absolute/example.ts")
  expect(resolveToolFilePath("src/example.ts")).toBe("src/example.ts")
  expect(fileName("D:\\workspace\\folder\\example.ts")).toBe("example.ts")

  const html = renderToStaticMarkup(createElement(ToolWorkspaceContext.Provider, { value: "D:\\homegrowh_harness" },
    edit("old", "new", "src/example.ts", true, 1, 0, "")))
  expect(html).toContain('title="D:/homegrowh_harness/src/example.ts"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain("D:/homegrowh_harness/src/example.ts")
})

test("Edit and Write bubble renders changed lines, filename and copy without a generic tool frame", () => {
  const editHtml = renderToStaticMarkup(createElement(DiffBubble, {
    mode: "edit", path: "D:/homegrowh_harness/src/example.ts",
    oldContent: "const x = 42\n", newContent: "const x = 43\n", startLine: 6, context: 2,
  }))
  expect(editHtml).toContain('title="D:/homegrowh_harness/src/example.ts">example.ts')
  expect(editHtml).toContain("file-diff-bubble__line--added")
  expect(editHtml).toContain("file-diff-bubble__line--removed")
  expect(editHtml).toContain("const x = 43")
  expect(editHtml).toContain("const x = 42")
  expect(editHtml).not.toContain("file-diff-bubble__hunk")
  expect(editHtml).toContain("Copy old and new content")

  const writeHtml = renderToStaticMarkup(createElement(DiffBubble, {
    mode: "write", path: "D:/homegrowh_harness/src/example.ts",
    oldContent: "", newContent: "line one\nline two\n",
  }))
  expect(writeHtml).toContain("file-diff-bubble__filename")
  expect(writeHtml).toContain("file-diff-bubble__line--added")
  expect(writeHtml).not.toContain("file-diff-bubble__line--removed")
  const collapsed = renderToStaticMarkup(write("hello", "src/a.txt", true))
  expect(collapsed).not.toContain("file-diff-bubble")
})
