import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { GitHubSplitLayout } from "../src/index.js"
import { constrainSplitWidth } from "../src/split_bar.js"

test("split preserves minimum panel widths without capping the left side at 520px", () => {
  expect(constrainSplitWidth(280, 1200)).toBe(280)
  expect(constrainSplitWidth(10, 1200)).toBe(180)
  expect(constrainSplitWidth(600, 1200)).toBe(600)
  expect(constrainSplitWidth(1000, 1200)).toBe(874)
  expect(constrainSplitWidth(600, 700)).toBe(374)
})

test("overlay split limits leave no phantom divider gap", () => {
  expect(constrainSplitWidth(1000, 1200, 0)).toBe(880)
  expect(constrainSplitWidth(600, 700, 0)).toBe(380)
  expect(constrainSplitWidth(600, 400, 0, 240)).toBe(160)
})

test("only two empty panels and the splitter are rendered", () => {
  const html = renderToStaticMarkup(<GitHubSplitLayout/>)
  expect(html.match(/<section/g)).toHaveLength(2)
  expect(html).toContain('role="separator"')
  expect(html).toContain('--github-explorer-width:260px')
  expect(html).toContain('aria-valuenow="260"')
  expect(html).not.toContain("<button")
})

test("Git split dimensions do not update React state shared with Code View or Explorer", () => {
  const review = readFileSync(new URL("../src/changes/changes.public.tsx", import.meta.url), "utf8")
  const demo = readFileSync(new URL("../src/split_layout.public.tsx", import.meta.url), "utf8")
  const stylesheet = readFileSync(new URL("../src/changes/changes.css", import.meta.url), "utf8")
  expect(review).toContain("useRef(EXPLORER_DEFAULT_WIDTH)")
  expect(review).toContain('splitLayoutRef.current?.style.setProperty("--github-explorer-width"')
  expect(review).not.toContain("setExplorerWidth")
  expect(review).not.toContain('window.addEventListener("resize"')
  expect(demo).toContain("useRef(SPLIT_DEFAULT_RIGHT_WIDTH)")
  expect(demo).not.toContain("setRightWidth")
  expect(stylesheet).not.toContain("github-review-body--viewport-resizing")
  expect(stylesheet).not.toContain("--github-frozen-diff-width")
  expect(stylesheet).not.toContain("var(--github-explorer-width, 40%)")
})
