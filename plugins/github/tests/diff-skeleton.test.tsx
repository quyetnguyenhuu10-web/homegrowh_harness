import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { FileDiffView } from "../src/diff/diff.public.js"
import type { ExplorerClient } from "../src/explorer/types.js"

test("selecting a file renders the startup-style skeleton on first paint", () => {
  const explorer = {} as ExplorerClient
  const html = renderToStaticMarkup(<FileDiffView explorer={explorer} filePath="C:\\repo\\file.ts"/>)
  expect(html).toContain('class="github-diff-skeleton"')
  expect(html).toContain('aria-label="Đang mở file"')
  expect(html.match(/class="github-diff-skeleton-row"/g)).toHaveLength(16)
  expect(html).not.toContain("Đang mở file…")
  expect(html).not.toContain('class="github-diff-code"')

  const empty = renderToStaticMarkup(<FileDiffView explorer={explorer} filePath={null}/>)
  expect(empty).not.toContain("github-diff-skeleton")
  const initial = renderToStaticMarkup(<FileDiffView explorer={explorer} filePath={null} loading/>)
  expect(initial).toContain("github-diff-skeleton")
})
