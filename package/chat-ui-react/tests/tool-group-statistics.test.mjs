import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Bun is the SDK UI bundling runtime. Node 24 cannot directly import the
// locale JSON referenced by compiled React modules without import attributes.
function renderStatistics() {
  const program = [
    'import { createElement } from "react"',
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { ToolGroupScroll } from "./dist/presentation/chat_container/tool_group_scroll.js"',
    'import { setLocale } from "./dist/i18n/locale.public.js"',
    'setLocale("en")',
    'const tool = (name, id) => ({ type: "tool", name, id, payload: { filePath: id } })',
    'const html = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "statistic-wrap", items: [tool("read", "a"), tool("write", "b"), tool("read", "c"), tool("write", "d")] }, "output"))',
    'const empty = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "statistic-empty", items: [] }))',
    'process.stdout.write(JSON.stringify({ html, empty }))',
  ].join("\n");
  const run = spawnSync("bun", ["-e", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", timeout: 30_000, windowsHide: true,
  });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  return JSON.parse(run.stdout);
}

test("tool statistics keep the chevron directly after the last word", () => {
  const { html, empty } = renderStatistics();
  const button = html.slice(html.indexOf("<button"), html.indexOf("</button>") + "</button>".length);
  assert.match(button, /class="tool-group__tool-counts"/);
  assert.match(button, /class="tool-group__stat-name">writes<\/span><svg class="tool-group__chevron"/);
  assert.equal((button.match(/class="tool-group__chevron"/g) ?? []).length, 1);
  assert.ok(button.indexOf('class="tool-group__chevron"') < button.indexOf("</button>"),
    "Chevron must stay in the same statistics text, not a trailing flex column");
  assert.match(button, /aria-expanded="true"/);
  assert.equal((empty.match(/class="tool-group__chevron"/g) ?? []).length, 1,
    "Empty group preserves its previous disclosure affordance");
});

test("running tool statistics paint one continuous diagonal sweep across wrapped lines", () => {
  const css = readFileSync(new URL(
    "../src/presentation/chat_container/tool_group_spacing.css", import.meta.url,
  ), "utf8");
  assert.match(css, /\.tool-group__tool-counts\s*\{\s*display: block;/);
  assert.match(css, /\.tool-group__stat:last-child\s*\{\s*white-space: nowrap;/);
  assert.match(css, /linear-gradient\(122deg, transparent/);
  assert.match(css, /background-size: var\(--statistics-sweep-band\) 100%, 100% 100%;/);
  assert.match(css, /animation: tool-group-statistics-sweep 2\.4s linear infinite;/);
  assert.match(css, /\.tool-group__statistics\[data-running="true"\] \.tool-group__tool-counts/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.tool-group__statistics\[aria-expanded="true"\] \.tool-group__chevron/);
});
