import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { AUTH, DEFAULT_PORT } from "./config.mjs";
import { toChatGptRequest } from "./request.mjs";

const MAX_BODY = 64 * 1024 * 1024;
function authorized(value, key) {
  const token = value?.replace(/^Bearer\s+/i, "");
  if (typeof token !== "string") return false;
  const a = Buffer.from(token), b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}
function safeLocal(req) {
  return ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(req.socket.remoteAddress)
    && /^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || "") && !req.headers.origin;
}
function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(data));
}
async function readBody(req) {
  let length = 0;
  const parts = [];
  for await (const part of req) {
    length += part.length;
    if (length > MAX_BODY) { const error = new Error("Request too large"); error.status = 413; throw error; }
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); }
  catch { const error = new Error("Invalid JSON request"); error.status = 400; throw error; }
}

/** Inspect SSE terminal semantics while transparently forwarding original bytes. */
export function createTerminalTracker() {
  let tail = "";
  let terminal = null;
  const decoder = new TextDecoder();
  const inspect = (frame) => {
    const event = frame.match(/(?:^|\n)event:\s*([^\n]+)/)?.[1]?.trim();
    const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let type = event;
    try { type = JSON.parse(data).type ?? type; } catch { /* Transparent proxy, downstream owns full parsing. */ }
    if (["response.completed", "response.failed", "response.incomplete", "error"].includes(type)) terminal = type;
  };
  return {
    feed(chunk) {
      tail += decoder.decode(chunk, { stream: true });
      let separator;
      while ((separator = /\r?\n\r?\n/.exec(tail)) !== null) {
        inspect(tail.slice(0, separator.index).replace(/\r\n/g, "\n"));
        tail = tail.slice(separator.index + separator[0].length);
      }
      if (tail.length > MAX_BODY) throw new Error("Unbounded SSE frame");
    },
    get terminal() { return terminal; },
  };
}

export function createGateway({ auth, apiKey, port = DEFAULT_PORT, fetchImpl = fetch, upstream = AUTH.upstream } = {}) {
  if (!auth) throw new TypeError("ChatGPT auth is required");
  if (typeof apiKey !== "string" || apiKey.length < 32) throw new TypeError("CHATGPT_LOCAL_KEY must have at least 32 characters");
  const controllers = new Set();
  let server = null;

  async function forward(req, res) {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", onClose);
    controllers.add(abort);
    try {
      const modelRequest = req.method === "POST" ? toChatGptRequest(await readBody(req)) : null;
      const token = await auth.access();
      const path = req.method === "GET" ? "/models" : "/responses";
      const response = await fetchImpl(upstream + path, {
        method: req.method, signal: abort.signal,
        headers: { Authorization: `Bearer ${token}`, Accept: req.method === "GET" ? "application/json" : "text/event-stream",
          ...(req.method === "POST" ? { "Content-Type": "application/json" } : {}) },
        ...(modelRequest ? { body: JSON.stringify(modelRequest) } : {}),
      });
      const contentType = response.headers.get("content-type") || "application/json";
      res.writeHead(response.status, { "Content-Type": contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      if (!response.body) { res.end(); return; }
      const tracker = req.method === "POST" && response.ok ? createTerminalTracker() : null;
      for await (const chunk of response.body) {
        if (tracker) tracker.feed(chunk);
        if (!res.write(chunk)) await once(res, "drain");
      }
      if (tracker && tracker.terminal !== "response.completed") {
        // response.failed/incomplete or premature EOF is not a successful turn.
        // Forwarded events remain intact; a truncated connection cannot become a success.
        if (!tracker.terminal) res.destroy(new Error("Upstream Responses stream terminated without response.completed"));
        else res.end(); // Native SSE parser must interpret the terminal failure event.
      } else res.end();
    } catch (error) {
      if (abort.signal.aborted || res.destroyed) return;
      if (res.headersSent) { res.destroy(error); return; }
      const httpStatus = error.status ?? (error instanceof TypeError ? 400 : error.message?.includes("Sign in") ? 503 : 502);
      json(res, httpStatus, { error: { type: "chatgpt_gateway_error", message: error.message,
        ...(error.code ? { code: error.code } : {}) } });
    } finally {
      controllers.delete(abort);
      res.off("close", onClose);
    }
  }
  async function start() {
    if (server) throw new Error("ChatGPT gateway already running");
    await auth.init();
    const next = createServer((req, res) => {
      if (!safeLocal(req)) return json(res, 403, { error: { message: "Loopback requests only" } });
      if (!authorized(req.headers.authorization, apiKey)) return json(res, 401, { error: { message: "Unauthorized" } });
      if (!((req.method === "POST" && req.url === "/v1/responses") ||
        (req.method === "GET" && req.url === "/v1/models"))) {
        return json(res, 404, { error: { message: "Unknown endpoint" } });
      }
      void forward(req, res);
    });
    await new Promise((resolve, reject) => {
        const fail = error => { next.off("listening", ready); reject(error); };
        const ready = () => { next.off("error", fail); resolve(); };
        next.once("error", fail);
        next.once("listening", ready);
        next.listen(port, "127.0.0.1");
    });
    server = next;
    return status();
  }
  function status() {
    return { running: !!server, endpoint: server ? `http://127.0.0.1:${server.address().port}/v1/responses` : null,
      models_endpoint: server ? `http://127.0.0.1:${server.address().port}/v1/models` : null, ...auth.status() };
  }
  async function stop() {
    auth.cancelLogin();
    for (const abort of controllers) abort.abort();
    if (!server) return;
    const existing = server;
    server = null;
    existing.closeAllConnections();
    await new Promise((resolve, reject) => existing.close(error => error ? reject(error) : resolve()));
  }
  return { start, stop, status, beginLogin: () => auth.beginLogin(), submitCallback: value => auth.submitCallback(value) };
}
