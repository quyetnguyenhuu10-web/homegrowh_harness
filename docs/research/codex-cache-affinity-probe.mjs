// Local-only protocol audit. No OAuth, external endpoint, or billed model call.
// Run from repo root: node docs/research/codex-cache-affinity-probe.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
const { WebSocketServer } = createRequire(new URL("../../plugins/codex_gateway/package.json", import.meta.url))("ws");
import { createGateway } from "../../plugins/codex_gateway/dist/backend/gateway.mjs";

const key = "research-local-only-0123456789abcdef0123456789abcdef";
const conversation = "research-cache-affinity";
const credentialManager = {
  load: async () => null,
  status: () => ({ connected: true, activeAccountId: "mock-account" }),
  access: async () => ({ token: "mock-not-a-real-token", accountId: "mock-account" }),
};
function summarize(headers, body) {
  const normalized = new Headers(headers);
  return {
    officialSessionHeaderMatches: normalized.get("session-id") === conversation,
    officialThreadHeaderMatches: normalized.get("thread-id") === conversation,
    underscoreSessionHeaderPresent: normalized.has("session_id"),
    underscoreThreadHeaderPresent: normalized.has("thread_id"),
    promptCacheKeyMatches: body.prompt_cache_key === conversation,
  };
}
async function send(endpoint) {
  const response = await fetch(endpoint + "?hh_conversation_id=" + conversation, {
    method: "POST", headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "codex/gpt-5.6-luna", input: "synthetic audit input" }),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  await response.text();
}
const result = {};
const httpGateway = createGateway({ apiKey: key, port: 0, credentialManager,
  websocketMode: "off", fetchImpl: async (_url, options) => {
    result.http = summarize(options.headers, JSON.parse(options.body));
    return new Response('data: {"type":"response.completed"}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    });
  },
});
try { await send((await httpGateway.start()).endpoint); }
finally { await httpGateway.stop(); }

const server = createServer();
const wss = new WebSocketServer({ server });
wss.on("connection", (socket, request) => socket.on("message", raw => {
  const body = JSON.parse(raw.toString());
  result.websocket = summarize(request.headers, body);
  socket.send(JSON.stringify({ type: "response.completed", response: {
    id: body.generate === false ? "mock-warmup" : "mock-generation", output: [],
  } }));
}));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const wsGateway = createGateway({ apiKey: key, port: 0, credentialManager,
  websocketMode: "auto", websocketEndpoint: `ws://127.0.0.1:${server.address().port}`,
  fetchImpl: async () => { throw new Error("Unexpected HTTP fallback"); },
});
try { await send((await wsGateway.start()).endpoint); }
finally {
  await wsGateway.stop();
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => server.close(resolve));
}
console.log(JSON.stringify(result, null, 2));
// This is an observation probe, not a provider cache-hit benchmark.
