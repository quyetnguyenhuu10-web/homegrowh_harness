import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DEFAULT_PORT, WEB_PREFIX } from "./config.mjs";
import { withBrowserTurnIdentity } from "./identity.mjs";
import { ToolRelay } from "./tool-relay.mjs";

const MAX_BODY = 64 * 1024 * 1024;
const MAX_EVENT_FRAME = 8 * 1024 * 1024;

function isAuthorized(value, key) {
  if (typeof value !== "string") return false;
  const secret = value.replace(/^Bearer\s+/i, "");
  const left = Buffer.from(secret), right = Buffer.from(key);
  return left.length === right.length && timingSafeEqual(left, right);
}
function localRequest(req) {
  return ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(req.socket.remoteAddress)
    && /^(?:127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? "")
    && !req.headers.origin;
}
function reply(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(value));
}
function respondError(res, status, message, code = "chatgpt_web_error") {
  reply(res, status, { error: { type: "chatgpt_web_error", code, message } });
}
async function requestBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY) throw Object.assign(new Error("Responses body too large"), { status: 413 });
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);
  let body;
  try { body = JSON.parse(buffer.toString("utf8")); }
  catch { throw Object.assign(new Error("Responses body must be valid JSON"), { status: 400 }); }
  if (!body || Array.isArray(body) || typeof body !== "object" ||
      typeof body.model !== "string" || !body.model.startsWith(WEB_PREFIX)) {
    throw Object.assign(new Error("Only ChatGPT Web models may be sent through this provider"), { status: 400 });
  }
  if (body.stream !== true) {
    throw Object.assign(new Error("ChatGPT Web provider requires streaming Responses requests"), { status: 400 });
  }
  return body;
}

export function createSseTerminal() {
  const decoder = new TextDecoder();
  let fragment = "";
  let terminal = null;
  const processFrame = frame => {
    const lines = frame.replace(/\r\n/g, "\n").split("\n");
    const declared = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let type = declared;
    try { type = JSON.parse(data).type ?? type; }
    catch { /* Original provider payload still flows unchanged. */ }
    if (["response.completed", "response.failed", "response.incomplete", "error"].includes(type)) terminal = type;
  };
  return {
    feed(bytes) {
      fragment += decoder.decode(bytes, { stream: true });
      let delim;
      while ((delim = /\r?\n\r?\n/.exec(fragment)) !== null) {
        processFrame(fragment.slice(0, delim.index));
        fragment = fragment.slice(delim.index + delim[0].length);
      }
      if (fragment.length > MAX_EVENT_FRAME) throw new Error("Oversized upstream SSE frame");
    },
    get terminal() { return terminal; },
  };
}

export function createGateway({ engine, localKey, port = DEFAULT_PORT, fetchImpl = fetch, enableMcpRelay = false } = {}) {
  if (!engine) throw new TypeError("ChatGPT Web engine is required");
  if (typeof localKey !== "string" || localKey.length < 40) throw new TypeError("ChatGPT Web proxy credential is missing");
  let server = null;
  let engineMode = null;
  const requests = new Set();
  const relay = enableMcpRelay ? new ToolRelay() : null;

  async function forwardRelay(upstream, turn) {
    if (!upstream.ok || !upstream.body) throw new Error(`ChatGPT Web upstream HTTP ${upstream.status}`);
    let remainder = "";
    const decoder = new TextDecoder();
    for await (const bytes of upstream.body) {
      remainder += decoder.decode(bytes, { stream: true });
      if (remainder.length > MAX_EVENT_FRAME) throw new Error("ChatGPT Web MCP SSE frame too large");
      let split;
      while ((split = /\r?\n\r?\n/.exec(remainder)) !== null) {
        const raw = remainder.slice(0, split.index) + "\n\n";
        remainder = remainder.slice(split.index + split[0].length);
        const type = raw.match(/^event:\s*(.+)$/m)?.[1];
        const data = raw.match(/^data:\s*(.+)$/m)?.[1];
        if (!type || !data || data === "[DONE]") continue;
        let eventData;
        try { eventData = JSON.parse(data); }
        catch { throw new Error("ChatGPT Web MCP SSE contains non-JSON event"); }
        relay.writeUpstream(turn, type, eventData, raw);
      }
    }
    if (!turn.ended) throw new Error("ChatGPT Web MCP turn ended without terminal event");
  }

  async function serve(req, res) {
    const abort = new AbortController();
    requests.add(abort);
    const close = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", close);
    try {
      if (req.method === "POST" && req.url === "/_hh/mcp/call" && relay) {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) throw Object.assign(new Error("MCP request exceeds size limit"), { status: 413 });
          chunks.push(chunk);
        }
        const args = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const result = await relay.call({ token: args.turn_token, toolName: args.tool_name,
          argumentsJson: JSON.stringify(args.arguments ?? {}) });
        return reply(res, 200, result);
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        const models = await engine.models();
        return reply(res, 200, { object: "list", data: models });
      }
      const body = await requestBody(req);
      if (relay && relay.resume(body, res)) return;
      // Strictly a browser-only compatibility marker. Never manufacture native
      // Codex workspace/tool authority for Full mode.
      if (engineMode !== "browser-only") {
        throw Object.assign(new Error("ChatGPT Web Full mode requires verified native MCP turn ownership"), { status: 409 });
      }
      const payload = withBrowserTurnIdentity(body, localKey);
      const relayTurn = relay?.open(payload, res);
      // No model can escape to the native Codex/API passthrough route.
      const upstream = await fetchImpl(engine.origin + "/v1/responses", {
        method: "POST", signal: relayTurn?.turn.abort.signal ?? abort.signal,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(relayTurn?.request ?? payload),
      });
      if (relayTurn) {
        // The upstream browser remains alive across Session V2 provider rounds.
        // MCP results are supplied by the following authenticated local request.
        void forwardRelay(upstream, relayTurn.turn).catch(error => relay.close(relayTurn.turn, error));
        return;
      }
      const type = upstream.headers.get("content-type") ?? "application/json";
      res.writeHead(upstream.status, { "Content-Type": type, "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff" });
      if (!upstream.body) { res.end(); return; }
      const terminal = upstream.ok ? createSseTerminal() : null;
      for await (const chunk of upstream.body) {
        if (terminal) terminal.feed(chunk);
        if (!res.write(chunk)) await once(res, "drain");
      }
      if (terminal && terminal.terminal === null) {
        // Fail closed: don't reinterpret truncated upstream SSE as a finished answer.
        res.destroy(new Error("ChatGPT Web SSE terminated without a terminal response event"));
      } else res.end();
    } catch (error) {
      if (res.destroyed || abort.signal.aborted) return;
      if (res.headersSent) { res.destroy(error); return; }
      respondError(res, error?.status ?? 502, error instanceof Error ? error.message : String(error));
    } finally {
      res.off("close", close);
      requests.delete(abort);
    }
  }

  async function start() {
    if (server) throw new Error("ChatGPT Web gateway is already running");
    const health = await engine.health();
    const pending = createServer((req, res) => {
      if (!localRequest(req)) return respondError(res, 403, "Loopback clients only");
      if (!isAuthorized(req.headers.authorization, localKey)) return respondError(res, 401, "Invalid local credential");
      if (!(req.method === "GET" && req.url === "/v1/models") &&
          !(req.method === "POST" && (req.url === "/v1/responses" || (relay && req.url === "/_hh/mcp/call")))) {
        return respondError(res, 404, "Unknown ChatGPT Web provider route");
      }
      void serve(req, res);
    });
    await new Promise((resolve, reject) => {
      const fail = err => { pending.off("listening", ready); reject(err); };
      const ready = () => { pending.off("error", fail); resolve(); };
      pending.once("error", fail);
      pending.once("listening", ready);
      pending.listen(port, "127.0.0.1");
    });
    engineMode = health.mode;
    server = pending;
    return { ...status(), upstream: health };
  }
  function status() {
    return {
      running: !!server,
      endpoint: server ? `http://127.0.0.1:${server.address().port}/v1/responses` : null,
      engine_origin: engine.origin,
      access: "chatgpt-web-session",
      mcp_relay: !!relay,
    };
  }
  async function stop() {
    if (!server) return;
    const owned = server;
    server = null;
    engineMode = null;
    relay?.stop();
    for (const controller of requests) controller.abort();
    owned.closeAllConnections();
    await new Promise((resolve, reject) => owned.close(err => err ? reject(err) : resolve()));
  }
  return { start, status, stop };
}
