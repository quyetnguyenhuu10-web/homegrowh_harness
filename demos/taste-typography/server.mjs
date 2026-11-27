import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, extname } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const production = join(root, "..", "..");
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/homegrowth_harness.svg", ["homegrowth_harness.svg", "image/svg+xml"]],
  ["/shell.css", ["shell.css", "text/css; charset=utf-8"]],
  ["/typography.css", ["typography.css", "text/css; charset=utf-8"]],
  ["/demo-real.js", ["demo-real.js", "text/javascript; charset=utf-8"]],
  ["/mode-bridge.js", ["mode-bridge.js", "text/javascript; charset=utf-8"]],
  ["/browser-preview.js", ["browser-preview.js", "text/javascript; charset=utf-8"]],
  ["/host-frame.css", ["host-frame.css", "text/css; charset=utf-8"]],
]);
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webp": "image/webp" };
function resolveAsset(path) {
  const direct = files.get(path);
  if (direct) return { filePath: join(root, direct[0]), type: direct[1] };
  if (path === "/source/desktop_shell.css")
    return { filePath: join(production, "host/renderer/src/desktop_shell.css"), type: types[".css"] };
  if (path === "/source/browser.css")
    return { filePath: join(production, "plugins/browser/src/panel/embedded.css"), type: types[".css"] };
  if (["/source/extension_tabs.css", "/source/extension_workspace.css", "/source/overview_panel.css",
    "/source/extension_panel.css", "/source/navigation_history.css"].includes(path))
    return { filePath: join(production, "host/renderer/src", path.slice("/source/".length)), type: types[".css"] };
  if (path === "/workspace/homegrowth_harness.svg")
    return { filePath: join(root, "homegrowth_harness.svg"), type: types[".svg"] };
  for (const plugin of ["workspace", "github", "browser", "host"]) {
    if (!path.startsWith("/" + plugin + "/")) continue;
    const segments = path.slice(plugin.length + 2).split("/");
    if (segments.some(part => !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(part))) return null;
    const name = segments.at(-1);
    if (!name || !types[extname(name)]) return null;
    return { filePath: join(root, "dist", plugin, ...segments), type: types[extname(name)] };
  }
  return null;
}
const port = Number(process.env.TASTE_DEMO_PORT ?? 8787);
const server = createServer(async (req, res) => {
  const name = new URL(req.url ?? "/", "http://localhost").pathname;
  const file = resolveAsset(name);
  if (!file || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    return;
  }
  try {
    const data = await readFile(file.filePath);
    res.writeHead(200, {
      "Content-Type": file.type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; object-src 'none'; frame-ancestors 'self'",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch (error) {
    res.writeHead(error?.code === "ENOENT" ? 404 : 500, { "Content-Type": "text/plain" }).end("Demo asset unavailable");
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log("Taste Typography Lab ready: http://127.0.0.1:" + port);
});
