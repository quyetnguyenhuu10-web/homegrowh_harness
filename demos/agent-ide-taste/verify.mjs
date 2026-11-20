import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const root = dirname(fileURLToPath(import.meta.url));
const read = file => readFile(resolve(root, file), "utf8");
const [build, server, html, ui, css, bridge, typography, git] = await Promise.all([
  read("build.mjs"), read("server.mjs"), read("index.html"), read("ui.js"), read("shell.css"),
  read("mode-bridge.js"), read("typography.css"), read("github-preview.tsx"),
]);
for (const term of ["package/chat-workspace/src/ui/runtime.public.tsx",
  "plugins/chat-workspace/src/production_web/bridge.ts", "plugins/browser/src/panel/embedded.ts",
  "plugins/github/src/index.js", "ide-workspace.css"]) {
  assert(build.includes(term) || git.includes(term), "Missing production-only import: " + term);
}
assert.match(git, /plugins\/github\/node_modules\/react-dom\/client\.js/);
assert.match(build, /demo\/dist|agent-ide-taste\/dist/);
assert(!build.includes("await import(\"./build-desktop"), "No production build process allowed");
for (const id of ["tabs", "rail", "browser", "chat", "review", "shell"]) {
  assert(server.includes('["' + id + '",'), "Source allowlist missing " + id);
}
for (const id of ["open-files", "agent-pane", "editor-pane", "hh-host-panel", "source-lines", "palette-backdrop", "resize-agent"])
  assert(html.includes('id="' + id + '"'), "IDE shell missing " + id);
assert.match(bridge, /ide-layout/);
assert.match(ui, /source-file\//);
assert.match(ui, /Ctrl|ctrlKey/);
assert.match(css, /@media\(max-width:670px\)/);
const tokens = [...typography.matchAll(/(?:^|[;{])\s*(--?[a-z][a-z-]*|color|font-size)\s*:/gm)].map(m => m[1]);
const allowed = /^(?:font-size|color|--chat-font-size|--md-text|--md-muted|--left-panel-(?:font-size|conversation-font-size|meta-font-size|text-(?:strong|primary|secondary|conversation|muted)))$/;
for (const token of tokens) assert(allowed.test(token), "Typography mode alters prohibited property: " + token);
for (const file of ["dist/workspace/runtime.public.js", "dist/workspace/runtime.public.css",
  "dist/github/github-preview.js", "dist/github/github-preview.css", "dist/browser/embedded.js"]) {
  assert((await stat(resolve(root, file))).size > 0, "Build missing " + file);
}
console.log("PASS: original React/CSS imports, isolated build, source allowlist, 3-pane IDE, typography-only mode (" + tokens.length + " properties)");
