import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Deliberately compile the real production React/CSS SOURCES directly into demo/dist.
// Never run the production build script: that would overwrite plugins/*/dist.
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const out = resolve(here, "dist");
const ws = resolve(out, "workspace");
const git = resolve(out, "github");
const browser = resolve(out, "browser");
await rm(out, { recursive: true, force: true });
for (const directory of [ws, git, browser]) await mkdir(directory, { recursive: true });

async function bundle(label, options) {
  const result = await Bun.build(options);
  if (!result.success) {
    for (const message of result.logs) console.error(message);
    throw new Error(`Demo-only ${label} build failed`);
  }
  console.log(label, result.outputs.map(item => item.path.slice(out.length + 1)).join(", "));
  return result;
}

await bundle("Chat Workspace production UI", {
  entrypoints: [resolve(repo, "package/chat-workspace/src/ui/runtime.public.tsx")],
  outdir: ws, target: "browser", format: "esm", splitting: true,
  naming: { entry: "runtime.public.[ext]", chunk: "chunks/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
  define: { "process.env.NODE_ENV": '"production"' },
});
await bundle("Real browser-only Host bridge", {
  entrypoints: [resolve(repo, "plugins/chat-workspace/src/production_web/bridge.ts")],
  outdir: ws, target: "browser", format: "iife", naming: { entry: "preview-bridge.[ext]" },
});
await bundle("Real MCP workspace controls", {
  entrypoints: [resolve(repo, "plugins/chat-workspace/src/production_web/controls.tsx")],
  outdir: ws, target: "browser", format: "esm", naming: { entry: "preview-controls.[ext]" },
});
await bundle("Real GitHubChanges plugin", {
  entrypoints: [resolve(here, "github-preview.tsx")], outdir: git,
  target: "browser", format: "esm", naming: { entry: "github-preview.[ext]", asset: "assets/[name]-[hash].[ext]" },
  define: { "process.env.NODE_ENV": '"production"' },
});
await bundle("Real Browser extension", {
  entrypoints: [resolve(repo, "plugins/browser/src/panel/embedded.ts")], outdir: browser,
  target: "browser", format: "iife", naming: { entry: "embedded.[ext]" },
});

let html = await readFile(resolve(repo, "package/chat-workspace/src/ui/index.html"), "utf8");
html = html.replace('<link rel="stylesheet" href="./app.css"/>', "")
  .replace('<script type="module" src="./app.js"></script>', "")
  .replace('<div id="desktop-startup" class="desktop-startup" role="status" aria-label="Đang khởi động Homegrowth Harness"><!--desktop-skeleton--></div>', "")
  .replace("</head>", `<link rel="stylesheet" href="/source/desktop_shell.css"/>
    <link rel="stylesheet" href="./runtime.public.css"/>
    <link rel="stylesheet" href="./preview-controls.css"/>
    <link rel="stylesheet" href="/ide-workspace.css"/>
    <link rel="stylesheet" href="/typography.css"/>
    <script defer src="/mode-bridge.js"></script>
    <script src="./preview-bridge.js"></script></head>`)
  .replace("</body>", `<script type="module" src="./preview-controls.js"></script></body>`);
await writeFile(resolve(ws, "index.html"), html);
await writeFile(resolve(ws, "mcp-samples.json"), await readFile(resolve(repo, "plugins/chat-workspace/src/production_web/mcp-samples.json")));
await writeFile(resolve(git, "index.html"), await readFile(resolve(here, "github-index.html")));
await writeFile(resolve(browser, "index.html"), await readFile(resolve(here, "browser-index.html")));
console.log("Build completed under demos/agent-ide-taste/dist only; no production files written.");
