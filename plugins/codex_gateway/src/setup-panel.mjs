import { Worker } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const contentTypes = { "panel.html": "text/html; charset=utf-8",
  "embedded.js": "text/javascript; charset=utf-8", "embedded.css": "text/css; charset=utf-8" };
const panels = new Map();
export async function openCodexSetupPanel(instanceId, rendererOrigin) {
  if (panels.has(instanceId)) throw Error("Codex panel instance already exists");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin)) throw Error("Invalid renderer origin");
  const prefix = "/" + randomBytes(24).toString("hex") + "/";
  let usageTask = null, usageWorker = null, closed = false;
  const usage = () => {
    if (usageTask) return usageTask;
    usageTask = new Promise((done, fail) => {
      const worker = new Worker(new URL("./usage.worker.mjs", import.meta.url));
      usageWorker = worker;
      const timer = setTimeout(() => { void worker.terminate(); }, 25000);
      worker.once("message", reply => { done(reply); void worker.terminate(); });
      worker.once("error", fail);
      worker.once("exit", code => {
        clearTimeout(timer);
        if (usageWorker === worker) usageWorker = null;
        fail({ source: "codex_gateway", operation: "read_usage", type: "worker_error",
          message: "Tác vụ đọc quota đã kết thúc.", data: [{ code }], causes: [] });
      });
    }).catch(cause => ({ value: null, error: cause?.source ? cause : {
      source: "codex_gateway", operation: "read_usage", type: "worker_error",
      message: cause instanceof Error ? cause.message : String(cause), data: [], causes: [],
    } })).finally(() => { usageTask = null; });
    return usageTask;
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const file = path.startsWith(prefix) ? path.slice(prefix.length) : "";
    if (file === "usage" && req.method === "GET") {
      if (closed || req.headers.origin !== rendererOrigin) {
        res.writeHead(403); res.end(); return;
      }
      res.setHeader("Access-Control-Allow-Origin", rendererOrigin);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      void usage().then(reply => { if (!res.destroyed) res.end(JSON.stringify(reply)); });
      return;
    }
    if (req.method !== "GET" || !Object.hasOwn(contentTypes, file)) {
      res.writeHead(404); res.end(); return;
    }
    res.setHeader("Access-Control-Allow-Origin", rendererOrigin);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", contentTypes[file]);
    void readFile(resolve(dist, file)).then(content => res.end(content), () => {
      res.writeHead(404); res.end();
    });
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  panels.set(instanceId, { server, cancel: () => {
    closed = true;
    if (usageWorker) void usageWorker.terminate();
  } });
  return { ready: true,
    url: `http://127.0.0.1:${server.address().port}${prefix}panel.html` };
}
export async function closeCodexSetupPanel(instanceId) {
  const panel = panels.get(instanceId);
  if (!panel) return { closed: true };
  panels.delete(instanceId);
  panel.cancel();
  const { server } = panel;
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  return { closed: true };
}
