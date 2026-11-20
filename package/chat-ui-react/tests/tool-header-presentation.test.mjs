import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
const source = name => readFileSync(new URL(`../src/presentation/chat_container/${name}`, import.meta.url), 'utf8')
test('tool headers and terminal controls share the reference 25px rhythm', () => {
  const css = source('tool_group_spacing.css')
  assert.match(css, /--tool-group-header-min-height: 25px/)
  assert.match(css, /--tool-header-text-size: 14px/)
  assert.match(css, /--tool-header-font-weight: 400/)
  assert.match(css, /\.tool-group__statistics\s*\{[^}]*padding-inline-start: var\(--tool-header-inline-inset\)/)
  assert.match(css, /\.transcript-row--tool \.tool-header\s*\{[^}]*padding-inline-start: var\(--tool-header-inline-inset\)/)
  assert.match(css, /gap: var\(--tool-header-content-gap\)/)
  assert.match(css, /\.tool-heading\.read-tool__heading\s*\{\s*align-items: center;/)
  assert.match(css, /\.tool-group__statistics\s*\{[^}]*font-weight: var\(--tool-header-font-weight\)/)
  assert.match(css, /\.tool-header\s*\{[^}]*font-weight: var\(--tool-header-font-weight\)/)
  assert.match(css, /\.terminal-run-tool__disclosure, \.terminal-finish-early__trigger\s*\)\s*\{\s*height: var\(--tool-group-header-min-height\)/)
  assert.match(css, /\.tool-group__content \.transcript-row--tool\s*\{\s*margin-block: 0;\s*padding-block: 0;/)
  assert.match(css, /\.terminal-command-list\s*\{[^}]*gap: var\(--tool-group-item-gap\)/)
})
test('long headers stay single-line and retain original full-value tooltips', () => {
  const css = source('tool_group_spacing.css')
  assert.match(css, /\.shell-tool__detail, \.tool-detail, \.tool-title,[\s\S]*?overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;/)
  assert.match(css, /\.tool-group__tool-counts\s*\{[^}]*text-overflow: ellipsis;\s*white-space: nowrap;/)
  const row = source('container.public.tsx')
  assert.match(row, /onMouseOver=/)
  assert.match(row, /!node.hasAttribute\("title"\) \|\| node.dataset.toolGeneratedTitle === "true"/)
  assert.match(row, /node.title = node.textContent\?\.trim\(\)/)
  assert.match(source('tool_group_scroll.tsx'), /title=\{statistics.tools.map/)
})

test('todo_write and todowrite share the supplied TaskListSquareRtl20Regular icon', () => {
  const routing = source('container.public.tsx')
  assert.match(routing, /case "todo_write":\s*case "todowrite"/)
  assert.match(routing, /return todoWriteTool\(payload.todos\)/)
  const code = `
    import { renderToStaticMarkup } from "react-dom/server"
    import { todoWriteTool } from "./dist/presentation/tools/todo_write/render_todo_write.js"
    process.stdout.write(renderToStaticMarkup(todoWriteTool([])))
  `
  const child = spawnSync('bun', ['-e', code], {
    cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  assert.equal(child.status, 0, child.stderr || String(child.error))
  const markup = child.stdout
  assert.match(markup, /data-tool-icon="custom"/)
  assert.match(markup, /viewBox="0 0 20 20"/)
  assert.match(markup, /M14\.354 7\.104a\.5\.5 0 1 0-\.707-\.708/)
  assert.match(markup, /M4 6a2 2 0 0 1 2-2h8/)
  assert.doesNotMatch(markup, /data-tool-icon="list-todo"/)
})
