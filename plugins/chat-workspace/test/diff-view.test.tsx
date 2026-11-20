import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { processPatch, wrapCoreCSS } from "@pierre/diffs"
import { ToolWorkspaceContext, resolveToolFilePath, fileName } from "../../../package/chat-ui-react/src/presentation/tools/file_path.shared_leaf.js"
import { buildDiffRows, DiffBubble, formatDiffCopy, snippetPatch } from "../../../package/chat-ui-react/src/presentation/tools/diff/diff_view.shared_leaf.js"
import { edit } from "../../../package/chat-ui-react/src/presentation/tools/edit/render_edit.js"
import { write } from "../../../package/chat-ui-react/src/presentation/tools/write/render_write.js"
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

test("Pierre receives forced red and green replacement snippets, not a computed file diff", () => {
  // Even equal lines must be marked as removed and added. Do not introduce
  // jsdiff/createPatch, matching/context or a whole-file comparison here.
  const patch = snippetPatch("D:/work/example.ts", "same\nold\nsame\n", "same\nnew\nsame\n", 8)
  expect(patch).toContain("@@ -8,3 +8,3 @@")
  expect(patch).toContain("-same\n-old\n-same\n+same\n+new\n+same\n")
  const parsed = processPatch(patch)
  expect(parsed.files).toHaveLength(1)
  expect(parsed.files[0]?.hunks).toHaveLength(1)
  expect(parsed.files[0]?.hunks[0]?.additionCount).toBe(3)
  expect(parsed.files[0]?.hunks[0]?.deletionCount).toBe(3)
  expect(parsed.files[0]?.hunks[0]?.hunkContent).toEqual([{
    type: "change", additions: 3, deletions: 3, additionLineIndex: 0, deletionLineIndex: 0,
  }])
  const writePatch = snippetPatch("D:/work/example.py", "", "print('ok')\nprint('done')\n")
  expect(writePatch).toContain("@@ -0,0 +1,2 @@")
  expect(processPatch(writePatch).files[0]?.hunks[0]?.deletionCount).toBe(0)
  expect(processPatch(writePatch).files[0]?.hunks[0]?.additionCount).toBe(2)
  expect(snippetPatch("empty.txt", "", "")).toBe("")
  expect(snippetPatch("file.ts", "old", "")).toContain("@@ -1,1 +0,0 @@")
})

test("REGRESSION: Pierre's core shadow CSS must be installed in the Bun Desktop bundle", () => {
  // Bun drops Pierre's side-effect web-component registration. Without the
  // library's own core CSS, gutter numbers render as blocks ABOVE the code,
  // which leaves the Edit/Write bubble apparently empty (confirmed in Electron).
  const source = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/tools/diff/diff_view.shared_leaf.tsx", import.meta.url), "utf8")
  expect(source).toContain('import { wrapCoreCSS } from "@pierre/diffs"')
  expect(source).toContain('sheet.replaceSync(wrapCoreCSS(""))')
  expect(source).toContain("shadow.adoptedStyleSheets = [pierreCoreSheet]")
  expect(source).toContain("attachPierreCoreStyles(host)")
  expect(source).toContain('shadow?.querySelector("pre")')
  expect(source).toContain('className="file-diff-bubble__fallback"')
  const core = wrapCoreCSS("")
  expect(core).toContain("[data-code]")
  expect(core).toContain("display: grid;")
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
  expect(html).toContain('class="edit-tool__path" title="D:/homegrowh_harness/src/example.ts">example.ts</span>')
  expect(html).not.toContain('>D:/homegrowh_harness/src/example.ts</span>')
})

test("Edit and Write bubble renders changed lines, filename and copy without a generic tool frame", () => {
  const editHtml = renderToStaticMarkup(createElement(DiffBubble, {
    mode: "edit", path: "D:/homegrowh_harness/src/example.ts",
    oldContent: "const x = 42\n", newContent: "const x = 43\n", startLine: 6, context: 2,
  }))
  expect(editHtml).toContain('title="D:/homegrowh_harness/src/example.ts">example.ts')
  // Pierre mounts its code renderer after hydration; SSR emits a real
  // diffs-container rather than static handcrafted colored rows.
  expect(editHtml).toContain("<diffs-container")
  expect(editHtml).toContain("file-diff-bubble__body")
  expect(editHtml).toContain("file-diff-bubble__added")
  expect(editHtml).toContain("file-diff-bubble__removed")
  expect(editHtml).not.toContain("file-diff-bubble__line--added")
  expect(editHtml).not.toContain("file-diff-bubble__hunk")
  expect(editHtml).toContain("Copy old and new content")

  const writeHtml = renderToStaticMarkup(createElement(DiffBubble, {
    mode: "write", path: "D:/homegrowh_harness/src/example.ts",
    oldContent: "", newContent: "line one\nline two\n",
  }))
  expect(writeHtml).toContain("file-diff-bubble__filename")
  expect(writeHtml).toContain("<diffs-container")
  expect(writeHtml).toContain("file-diff-bubble__added")
  expect(writeHtml).not.toContain("file-diff-bubble__removed")
  const collapsed = renderToStaticMarkup(write("hello", "src/a.txt", true))
  expect(collapsed).not.toContain("file-diff-bubble")
})
