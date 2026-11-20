import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const source = readFileSync(new URL("../src/presentation/chat_container/streamdown_renderer.tsx", import.meta.url), "utf8")
const css = readFileSync(new URL("../src/presentation/chat_container/streamdown.generated.css", import.meta.url), "utf8")
const theme = readFileSync(new URL("../src/presentation/chat_container/theme.css", import.meta.url), "utf8")

test("Markdown tables use compiled native Tailwind sticky headings, not a cloned table", () => {
  for (const utility of ["sticky", "top-0", "z-10"])
    assert.ok(source.includes(`[&_[data-streamdown=table-header]]:${utility}`))
  assert.match(css, /\[data-streamdown="?table-header"?\][\s\S]{0,100}position:\s*sticky/)
  assert.match(source, /tableMaxHeight="min\(60vh, 480px\)"/)
  assert.doesNotMatch(theme, /--chat-table-header-(?:bg|divider)/)
  const headerRule = theme.match(/\[data-streamdown="table-wrapper"\] \[data-streamdown="table-header"\]\s*\{([^}]+)\}/)?.[1]
  assert.ok(headerRule)
  assert.equal(headerRule.trim(), "background-color: var(--muted);")
  assert.doesNotMatch(source, /table-header\]\]:(?:bg-|border-|shadow-)/)
})

test("actual reply rendering keeps table semantics, bounded viewport and native controls", () => {
  const result = spawnSync("bun", ["-e", `
    import { createElement } from "react";
    import { renderToStaticMarkup } from "react-dom/server";
    import { StreamdownReply } from "./src/presentation/chat_container/streamdown_renderer.tsx";
    const content = "| Name | Value |\\n| --- | --- |\\n| One | Two |";
    const rendering = { plugins: {}, rehypePlugins: [], attachClipboard() {}, attachHeaderLabels() {} };
    for (const streaming of [false, true]) {
      const html = renderToStaticMarkup(createElement(StreamdownReply, {content, streaming, rendering}));
      console.log(JSON.stringify(html));
    }
    process.exit(0);
  `], { cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  for (const line of result.stdout.trim().split("\n")) {
    const html = JSON.parse(line)
    assert.match(html, /<thead[^>]*class="[^"]*bg-muted\/80[^"]*"[^>]*data-streamdown="table-header"/)
    assert.match(html, /<th[^>]*data-streamdown="table-header-cell"/)
    assert.match(html, /max-height:min\(60vh, 480px\)/)
    assert.equal((html.match(/<table\b/g) ?? []).length, 1)
    assert.match(html, /\[&amp;_\[data-streamdown=table-header\]\]:sticky/)
    assert.match(html, /<button/)
  }
})
