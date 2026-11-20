import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("Git tree viewport disables react-window GPU promotion without changing virtual rows", () => {
  const css = readFileSync(new URL("../src/explorer/tree.css", import.meta.url), "utf8")
  // react-window supplies willChange: "transform" as an inline style. The
  // scoped !important rule is necessary to keep text and SVG icons crisp.
  expect(css).toMatch(/\.github-explorer\s+\[role="tree"\]\s*>\s*div\s*\{\s*will-change:\s*auto\s*!important\s*;/)
  // Keep row sizing/positioning owned by Arborist. Open File is unaffected.
  expect(css).not.toMatch(/\.of-tree/)
})
