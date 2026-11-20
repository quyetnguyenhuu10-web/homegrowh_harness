import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("file read failure centers its message and retry button within the content view", () => {
  const css = readFileSync(new URL("../src/panel/runtime.css", import.meta.url), "utf8")
  const rule = /\.of-retry\{([^}]*)\}/u.exec(css)?.[1]
  expect(rule).toBeDefined()
  for (const property of ["position:absolute", "inset:0", "display:flex", "flex-direction:column", "align-items:center", "justify-content:center", "text-align:center"])
    expect(rule).toContain(property)
  expect(css).toMatch(/\.of-retry p\{margin:0\}/u)
  expect(css).toMatch(/\.of-panel \.of-retry button\{[^}]*padding:6px 14px/u)
})

test("binary-file placeholder is centered in both directions", () => {
  const css = readFileSync(new URL("../src/panel/runtime.css", import.meta.url), "utf8")
  const rule = /\.of-unavailable\{([^}]*)\}/u.exec(css)?.[1]
  expect(rule).toBeDefined()
  for (const property of ["display:grid", "place-items:center", "flex:1", "min-height:0", "text-align:center", "margin:0"])
    expect(rule).toContain(property)
})
