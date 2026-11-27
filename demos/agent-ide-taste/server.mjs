import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const mime = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".woff2": "font/woff2",
};
const staticFiles = new Map([
  ["/", "index.html"], ["/index.html", "index.html"], ["/shell.css", "shell.css"],
  ["/ui.js", "ui.js"], ["/mode-bridge.js", "mode-bridge.js"],
  ["/typography.css", "typography.css"], ["/ide-workspace.css", "ide-workspace.css"],
  ["/ide-github.css", "ide-github.css"], ["/browser-preview.js", "browser-preview.js"],
  ["/homegrowth_harness.svg", "homegrowth_harness.svg"],
]);
const sourceCss = new Map([
  ["/source/desktop_shell.css", "host/renderer/src/desktop_shell.css"],
  ["/source/browser.css", "plugins/browser/src/panel/embedded.css"],
  ["/source/extension_tabs.css", "host/renderer/src/extension_tabs.css"],
  ["/source/extension_workspace.css", "host/renderer/src/extension_workspace.css"],
]);
const sourceFiles = new Map([
  ["tabs", "host/renderer/src/extension_tabs.css"],
  ["rail", "package/chat-ui-react/src/presentation/navigation/home_rail.css"],
  ["browser", "plugins/browser/src/panel/embedded.ts"],
  ["chat", "package/chat-ui-react/src/presentation/chat_container/theme.css"],
  ["review", "plugins/github/src/changes/changes.public.tsx"],
  ["shell", "host/renderer/src/desktop_shell.css"],
]);
function asset(path) {
  if (staticFiles.has(path)) {
    const name = staticFiles.get(path);
    return [join(here, name), mime[extname(name)]];
  }
  if (sourceCss.has(path)) return [join(repo, sourceCss.get(path)), mime[".css"]];
  if (path.startsWith("/source-file/")) {
    const name = path.slice("/source-file/".length);
    return sourceFiles.has(name)
      ? [join(repo, sourceFiles.get(name)), "text/plain; charset=utf-8"] : null;
  }
  if (path === "/workspace/homegrowth_harness.svg")
    return [join(here, "homegrowth_harness.svg"), mime[".svg"]];
  for (const plugin of ["workspace", "github", "browser"]) {
    if (!path.startsWith("/" + plugin + "/")) continue;
    const segments = path.slice(plugin.length + 2).split("/");
    if (!segments.every(part => /^[\w-]+(?:\.[\w-]+)*$/.test(part))) return null;
    const kind = mime[extname(segments.at(-1) ?? "")];
    return kind ? [join(here, "dist", plugin, ...segments), kind] : null;
  }
  return null;
}
const port = Number(process.env.AGENT_IDE_PORT || 8788);
createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  const resolved = asset(path);
  if (!resolved || !["HEAD", "GET"].includes(request.method ?? "")) {
    response.writeHead(404).end("Not found"); return;
  }
  try {
    const data = await readFile(resolved[0]);
    response.writeHead(200, {
      "Content-Type": resolved[1], "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; object-src 'none'; frame-ancestors 'self'",
    });
    response.end(request.method === "HEAD" ? undefined : data);
  } catch (error) {
    response.writeHead(error?.code === "ENOENT" ? 404 : 500).end("Unavailable");
  }
}).listen(port, "127.0.0.1", () => console.log("Agent IDE preview: http://127.0.0.1:" + port));
