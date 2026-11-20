import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { RichContent, codeLanguage } from "../src/panel/rich_content.js"
const render = (content: string, markdown = true, path = "README.md") => renderToStaticMarkup(<RichContent content={content} markdown={markdown} path={path} onNavigate={() => {}} />)
test("Markdown renders GFM tables/tasks/strikethrough/footnotes, math, sanitized HTML and code", () => {
  const html = render('# Hello\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n- [x] done\n\n~~gone~~\n\n$E=mc^2$\n\nA note[^a].\n\n[^a]: footnote\n\n```ts\nconst answer = 42\n```\n\n<details><summary>More</summary>safe</details>')
  expect(html).toContain("<table>"); expect(html).toContain('type="checkbox"'); expect(html).toContain("<del>gone</del>")
  expect(html).toContain("katex"); expect(html).toContain("footnote"); expect(html).toContain("hljs-keyword")
  expect(html).toContain("<details>")
})
test("repository scripts, event handlers, dangerous links and remote images cannot execute or track", () => {
  const html = render('<script>alert(1)</script><img src="https://tracker.invalid/x" onerror="alert(2)"><iframe src="https://evil.invalid"></iframe>\n\n[bad](javascript:alert%281%29)\n\n[good](https://example.com)')
  expect(html).not.toContain("<script"); expect(html).not.toContain("onerror"); expect(html).not.toContain("<iframe")
  expect(html).not.toContain("javascript:"); expect(html).not.toContain("tracker.invalid")
  expect(html).toContain('rel="noreferrer noopener"')
})
test("source is escaped and highlighted without fabricating diffs; unknown extensions stay text", () => {
  const html = render('const value = "<script>"', false, "code.ts")
  expect(html).toContain("hljs-keyword"); expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>")
  expect(codeLanguage("thing.unknown-extension")).toBe("plaintext")
  expect(codeLanguage("Dockerfile")).toBe("dockerfile")
  expect(codeLanguage("app.rs")).toBe("rust")
})
