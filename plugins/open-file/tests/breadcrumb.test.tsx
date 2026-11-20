import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { Breadcrumb } from "../src/panel/breadcrumb.js"
test("path segments use static right-facing chevrons, not expand/collapse controls", () => {
  const html = renderToStaticMarkup(<Breadcrumb path={'D:\\repo\\src\\index.ts'}/>)
  expect(html.match(/of-crumb-chevron/gu)?.length).toBe(3)
  expect(html).toContain("D:"); expect(html).toContain("index.ts")
  expect(html).not.toContain("button"); expect(html).not.toContain("aria-expanded")
  expect(html).toContain('d="m6 3 5 5-5 5"')
  expect(html).toContain('tabindex="0"')
})

test("long paths keep native draggable scrollbar with a dark 2px visual thumb", () => {
  const css = readFileSync(new URL("../src/panel/runtime.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.of-breadcrumb\s*\{[^}]*overflow-x:auto;overflow-y:hidden;/u)
  expect(css).toContain(".of-breadcrumb::-webkit-scrollbar{height:8px;background:transparent}")
  expect(css).toContain(".of-breadcrumb::-webkit-scrollbar-track{background:transparent}")
  expect(css).toContain(".of-breadcrumb::-webkit-scrollbar-thumb{border-top:3px solid transparent;border-bottom:3px solid transparent;border-radius:2px;background:#868686;background-clip:padding-box}")
  expect(css).not.toContain("scrollbar-width:none")
  expect(css).not.toContain(".of-breadcrumb::-webkit-scrollbar{display:none}")
})

test("file tree scrolls horizontally using the same thin scrollbar palette as the repository explorer", () => {
  const css = readFileSync(new URL("../src/panel/runtime.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.of-tree\{[^}]*overflow-x:auto;overflow-y:auto;/u)
  expect(css).toContain(".of-tree,.of-document{scrollbar-width:thin;scrollbar-color:#414141 transparent}")
  expect(css).toContain(".of-tree-content{min-width:100%;box-sizing:border-box}")
  expect(css).toContain(".of-entry-name{flex:none;min-width:0;overflow:visible;text-overflow:clip}")
})
