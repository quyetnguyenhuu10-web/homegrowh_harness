import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const panels = new Map();
const errors = [];
const assets = { "panel.html": "text/html; charset=utf-8", "embedded.js": "text/javascript; charset=utf-8",
  "embedded.css": "text/css; charset=utf-8" };
function errorOf(operation, cause) {
  if (cause?.source && Array.isArray(cause.data) && Array.isArray(cause.causes)) return cause;
  return { source: "good-night", operation, type: cause?.name || "system_error",
    message: cause instanceof Error ? cause.message : String(cause),
    data: [{ code: cause?.code ?? null, syscall: cause?.syscall ?? null, path: cause?.path ?? null }],
    causes: cause?.cause ? [errorOf(operation, cause.cause)] : [] };
}
export const plugin = {
  async invoke({ api, input = {} }) {
    if (api === 1) return errors.splice(0);
    const operation = ({ 2: "describe", 3: "open", 4: "close" })[api] || "invoke";
    try {
      if (api === 2) return { pluginId: "good-night", entry: "panel.html" };
      if (api === 3) {
        const { instanceId, rendererOrigin } = input;
        if (typeof instanceId !== "string" || !instanceId || panels.has(instanceId))
          throw new TypeError("Panel instance must be unique and nonempty");
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin))
          throw new TypeError("Invalid renderer origin");
        // Load first: a missing build never leaves a listening server behind.
        const buffers = new Map(await Promise.all(Object.keys(assets).map(async file =>
          [file, await readFile(new URL(`../dist/${file}`, import.meta.url))])));
        const prefix = "/" + randomBytes(24).toString("hex") + "/";
        const server = createServer((req, res) => {
          const path = new URL(req.url, "http://127.0.0.1").pathname;
          const file = path.startsWith(prefix) ? path.slice(prefix.length) : "";
          if (req.method !== "GET" || !Object.hasOwn(assets, file)) {
            res.writeHead(404); res.end(); return;
          }
          res.writeHead(200, { "Content-Type": assets[file], "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": rendererOrigin, "X-Content-Type-Options": "nosniff" });
          res.end(buffers.get(file));
        });
        await new Promise((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
        panels.set(instanceId, server);
        return { ready: true, url: `http://127.0.0.1:${server.address().port}${prefix}panel.html` };
      }
      if (api === 4) {
        if (typeof input.instanceId !== "string" || !input.instanceId) throw new TypeError("Missing instanceId");
        const server = panels.get(input.instanceId);
        if (server) {
          panels.delete(input.instanceId);
          server.closeAllConnections();
          await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
        }
        return { closed: true };
      }
      throw new TypeError("Unknown plugin API");
    } catch (cause) {
      const error = errorOf(operation, cause); errors.push(error);
      return { value: null, error };
    }
  },
};
