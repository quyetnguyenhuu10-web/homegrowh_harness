import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("HTML spinner rotates continuously and is opacity-hidden without losing animation", () => {
  const css = readFileSync(new URL("../src/panel/runtime.css", import.meta.url), "utf8")
  const jsx = readFileSync(new URL("../src/panel/file_spinner.tsx", import.meta.url), "utf8")
  expect(jsx).toContain('<span className="of-file-spinner" aria-hidden="true"/>')
  expect(css).toMatch(/\.of-file-spinner\{[^}]*will-change:transform;animation:of-file-spin\s+\.8s\s+linear\s+infinite/u)
  expect(css).toMatch(/@keyframes of-file-spin\{to\{transform:rotate\(360deg\)\}\}/u)
  expect(css).toMatch(/\.of-file-loading\[data-active=false\]\{opacity:0\}/u)
  expect(css).not.toMatch(/prefers-reduced-motion:reduce\)\{\.of-file-spinner\{animation:none/u)
})
