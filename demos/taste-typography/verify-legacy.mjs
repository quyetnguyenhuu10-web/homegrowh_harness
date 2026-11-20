import fs from "node:fs";
import assert from "node:assert/strict";
const css = fs.readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("./demo.js", import.meta.url), "utf8");
const match = css.match(/:root\[data-mode="taste"\]\s*\{([^}]*)\}/);
assert.ok(match, "Missing isolated taste mode");
const declarations = match[1].split(";").map(line => line.trim()).filter(Boolean);
assert.ok(declarations.length >= 15, "Expected type hierarchy");
for (const decl of declarations) {
  assert.match(decl, /^--(?:size|ink)-[\w-]+\s*:/, "Only text-size/color tokens can differ");
  if (decl.startsWith("--size")) assert.match(decl, /:\s*[\d.]+px$/);
  if (decl.startsWith("--ink")) assert.match(decl, /:\s*#[0-9a-fA-F]{3,6}$/);
}
assert.ok(html.includes('id="right-panel"') && html.includes('class="app-rail"'));
assert.ok(js.includes('document.documentElement.dataset.mode'));
const sizes = [...match[1].matchAll(/--size-[\w-]+:\s*([\d.]+)px/g)].map(m => Number(m[1]));
assert.ok(sizes.every(x => x >= 12 && x <= 18), "Text sizes remain in a restrained app range");
console.log("PASS typography-only mode, app frame and comparison interaction:", declarations.length, "tokens");
