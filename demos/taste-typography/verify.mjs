import { readFile, stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = dirname(fileURLToPath(import.meta.url));
const read = file => readFile(resolve(root, file), "utf8");
const [build, server, html, typography, bridge, workspaceHtml, gitHtml, browserHtml, gitEntry] = await Promise.all([
  read("build.mjs"), read("server.mjs"), read("index.html"), read("typography.css"),
  read("mode-bridge.js"), read("dist/workspace/index.html"), read("dist/github/index.html"),
  read("dist/browser/index.html"), read("github-preview.tsx"),
]);
assert.match(build, /package\/chat-workspace\/src\/ui\/runtime\.public\.tsx/);
assert.match(build, /plugins\/chat-workspace\/src\/production_web\/bridge\.ts/);
assert.match(build, /plugins\/browser\/src\/panel\/embedded\.ts/);
assert.match(gitEntry, /GitHubChanges/);
assert.match(gitEntry, /ExplorerClient/);
assert.doesNotMatch(build, /import\(["']\.\.\/\.\.\/plugins\/chat-workspace\/scripts\/build-desktop/);
assert.match(server, /host\/desktop\/src\/desktop_shell\.css/);
assert.match(server, /plugins\/browser\/src\/panel\/embedded\.css/);
assert.match(html, /id="workspace"/);
const hostSource = await read("host-frame.ts");
assert.match(hostSource, /installHostLayoutOwner/);
assert.match(hostSource, /class="hh-right-panel-slot"/);
assert.match(hostSource, /class="extension-workspace"/);
assert.match(hostSource, /class="extension-content"/);
for (const name of ["github", "browser"]) assert.match(hostSource, new RegExp(`/${name}/index\\.html`));
assert.match(build, /frame-src 'self'/);
assert.match(workspaceHtml, /frame-src 'self'/);
assert.match(workspaceHtml, /preview-bridge\.js/);
assert.match(gitHtml, /github-preview\.js/);
assert.match(browserHtml, /embedded\.js/);
assert.match(bridge, /addEventListener\("message"/);
assert.match(await read("demo-real.js"), /postMessage/);
assert.doesNotMatch(html, /id="editor-pane"|id="command-overlay"/);
assert.doesNotMatch(build, /ide-workspace\.css/);
const names = [...typography.matchAll(/(?:^|[;{])\s*(--?[a-z][a-z-]*|color|font-size)\s*:/gm)].map(match => match[1]);
assert(names.length >= 15, "Missing typography tokens");
const allowed = /^(?:font-size|color|--chat-font-size|--md-text|--md-muted|--left-panel-(?:font-size|conversation-font-size|meta-font-size|text-(?:strong|primary|secondary|conversation|muted)))$/;
for (const property of names) assert(allowed.test(property), `Non-typographic property: ${property}`);
assert(!typography.includes("background:"), "Typography cannot change backgrounds");
for (const file of ["dist/workspace/runtime.public.js", "dist/workspace/runtime.public.css",
  "dist/github/github-preview.js", "dist/github/github-preview.css", "dist/browser/embedded.js", "dist/host/host-frame.js"]) {
  assert((await stat(resolve(root, file))).size > 0, `Missing build output: ${file}`);
}
console.log(`PASS: one-way production imports, actual plugin bundles, ${names.length} typography-only declarations, isolated demo output`);
