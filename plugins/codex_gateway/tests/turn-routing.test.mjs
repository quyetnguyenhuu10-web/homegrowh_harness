import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { createCodexTurnRouting, requestTurn } from "../dist/backend/websocket.mjs";
import { createCodexCacheState } from "../dist/backend/plugin.public.mjs";
import { createGateway } from "../dist/backend/plugin.public.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";

const KEY = "turn-routing-test-0123456789abcdef0123456789abcdef";
const id = "conversation-routing";
const owner = "a:a";
function disk() {
  const base = resolve(import.meta.dirname, "../../../.verify-codex-durable");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "turn-"));
  mkdirSync(join(root, "project", id), { recursive: true });
  return { root, store: () => createCodexCacheState({ databaseRoot: root, secret: KEY }),
    close: () => rmSync(root, { recursive: true, force: true }) };
}

test("native loop_id boundary distinguishes identical text and survives changed history", () => {
  const payload = { input: [{ role: "user", content: "same" }] };
  const req = loop => ({ headers: { "x-hh-loop-id": loop } });
  const first = requestTurn(req("L1"), payload);
  assert.notEqual(first, requestTurn(req("L2"), payload));
  assert.equal(first, requestTurn(req("L1"), { input: [{ role: "user", content: "compacted" }] }));
  assert.throws(() => requestTurn(req("bad/id"), payload), { status: 400 });
  assert.throws(() => requestTurn(req(["L1", "L2"]), payload), { status: 400 });
  assert.notEqual(first, requestTurn({ headers: {} }, payload));
});

test("routing token is OnceLock per loop, durable, and never restored after an observed owner switch", () => {
  const fx = disk();
  try {
    let routing = createCodexTurnRouting({ cacheState: fx.store() });
    let turn = routing.begin(owner, id, "loop:L1");
    turn.capture("token-1"); turn.capture("must-not-replace");
    assert.equal(turn.token(), "token-1");
    routing.clear();
    routing = createCodexTurnRouting({ cacheState: fx.store() });
    turn = routing.begin(owner, id, "loop:L1");
    assert.equal(turn.token(), "token-1");
    assert.equal(routing.begin("b:b", id, "loop:L1").token(), null);
    assert.equal(routing.begin(owner, id, "loop:L1").token(), null);
    routing.begin(owner, id, "loop:L1").capture("new-owner-generation");
    assert.equal(routing.begin(owner, id, "loop:L2").token(), null);
    routing.clear();
    routing = createCodexTurnRouting({ cacheState: fx.store() });
    assert.equal(routing.begin(owner, id, "loop:L2").token(), null);
    assert.equal(fx.store().load(owner, id).turnRouting.turn, "loop:L2");
  } finally { fx.close(); }
});

test("a failed durable token commit cannot become a successful memory-only pin", () => {
  let failing = false;
  const cause = new Error("disk full");
  const routing = createCodexTurnRouting({ cacheState: {
    load: () => ({}), save: () => { if (failing) throw cause; },
  } });
  const turn = routing.begin(owner, id, "L1");
  failing = true;
  assert.throws(() => turn.capture("secret"), error => error === cause);
  assert.equal(turn.token(), null);
});

test("HTTP keeps loop token through restart, never replays cookies, clears on new loop/account, and forwards actual SSE usage", async () => {
  const fx = disk();
  let account = "a", gateway, calls = [];
  const input = [{ role: "user", content: "same text" }];
  async function start() {
    gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "off", cacheDatabaseRoot: fx.root,
      credentialManager: { load: async () => null, status: () => ({ activeAccountId: account }),
        access: async () => ({ token: "fixture", accountId: account }) },
      fetchImpl: async (_url, options) => {
        calls.push({ headers: options.headers, body: JSON.parse(options.body) });
        return new Response('data: {"type":"response.completed","response":{"id":"http-response","output":[],"usage":{"input_tokens":1024,"input_tokens_details":{"cached_tokens":768}}}}\n\n',
          { headers: { "Content-Type": "text/event-stream", "x-codex-turn-state": `token-${calls.length}`,
            "Set-Cookie": "__oailb=route; Path=/; Max-Age=3600; Secure" } });
      } });
    return (await gateway.start()).endpoint;
  }
  const send = async (url, loop, body = input) => {
    const response = await fetch(url + "?hh_conversation_id=" + id, {
      method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json", "X-HH-Loop-Id": loop },
      body: JSON.stringify({ model: "codex/gpt-5.6-luna", instructions: "stable", input: body }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.equal(response.headers.get("x-codex-turn-state"), null);
    assert.equal(JSON.parse(text.slice(6)).response.usage.input_tokens_details.cached_tokens, 768,
      "forward mock provider usage unchanged; this is NOT proof of a live hit");
  };
  try {
    let url = await start();
    await send(url, "L1");
    await gateway.stop(); url = await start();
    await send(url, "L1", [{ role: "user", content: "compacted/intervened context" }]);
    await send(url, "L1");
    await send(url, "L2"); // Identical input is still a new logical loop.
    account = "b"; await send(url, "L2");
    account = "a"; await send(url, "L2");
    assert.deepEqual(calls.map(x => x.headers["x-codex-turn-state"]),
      [undefined, "token-1", "token-1", undefined, undefined, undefined]);
    assert.equal(calls[1].headers.Cookie, undefined,
      "routing cookies belong to the old process and must not survive restart");
    assert.equal(calls[2].headers.Cookie, undefined,
      "a cookie received after restart must never be replayed");
    assert.ok(calls.every(x => x.headers["session-id"] === id && x.body.prompt_cache_key === id));
    assert.deepEqual(calls[0].body.input[0], calls[1].body.input[0]);
    assert.ok(calls.every(x => x.body.previous_response_id === undefined));
    assert.ok(calls.every(x => x.headers["x-hh-loop-id"] === undefined));
    assert.ok(calls.every(x => !JSON.stringify(x.body).includes("L1")));
  } finally { await gateway?.stop(); fx.close(); }
});

test("invalid local loop IDs fail before credentials/upstream and never become routing keys", async () => {
  let accessCalls = 0;
  const gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "off",
    credentialManager: { load: async () => null, status: () => ({}), access: async () => {
      accessCalls++; throw new Error("must not resolve credentials for invalid metadata");
    } } });
  try {
    const { endpoint } = await gateway.start();
    for (const loop of ["", "../wrong", "L1, L2", "x".repeat(161)]) {
      const response = await fetch(endpoint + "?hh_conversation_id=" + id, {
        method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json", "X-HH-Loop-Id": loop },
        body: JSON.stringify({ model: "codex/gpt-5.6-luna", input: "same text" }),
      });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error.message, /Invalid X-HH-Loop-Id/);
    }
    assert.equal(accessCalls, 0);
  } finally { await gateway.stop(); }
});

test("WS reconnect sends loop routing in handshake and events; identical text in a new loop clears it", async () => {
  const server = createServer(), wss = new WebSocketServer({ server });
  const handshakes = [], requests = [], sockets = [];
  wss.on("headers", headers => headers.push(`x-codex-turn-state: private-token-${handshakes.length + 1}`));
  wss.on("connection", (socket, request) => {
    handshakes.push(request.headers); sockets.push(socket);
    socket.on("message", raw => {
      const body = JSON.parse(raw.toString()); requests.push(body);
      socket.send(JSON.stringify({ type: "response.completed", response: {
        id: `resp-${requests.length}`, status: "completed", output: [],
      } }));
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const local = `ws://127.0.0.1:${server.address().port}`;
  class LocalWebSocket extends WebSocket {
    constructor(_url, options) { super(local, options); }
  }
  const diagnostics = [];
  const gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "auto", WebSocketClass: LocalWebSocket,
    onWebSocketDiagnostic: value => diagnostics.push(value),
    credentialManager: { load: async () => null, status: () => ({ activeAccountId: "a" }),
      access: async () => ({ token: "fixture", accountId: "a" }) } });
  try {
    const { endpoint } = await gateway.start();
    const send = async loop => {
      const response = await fetch(endpoint + "?hh_conversation_id=" + id, {
        method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json", "X-HH-Loop-Id": loop },
        body: JSON.stringify({ model: "codex/gpt-5.6-luna", input: "identical text" }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      await response.text();
    };
    await send("L1");
    const closed = once(sockets[0], "close"); sockets[0].terminate(); await closed;
    await send("L1");
    assert.equal(handshakes[1]["x-codex-turn-state"], "private-token-1");
    assert.equal(requests.at(-1).client_metadata["x-codex-turn-state"], "private-token-1");
    assert.ok(requests.every(body => body["x-hh-loop-id"] === undefined));
    await send("L2");
    assert.equal(requests.at(-1).client_metadata?.["x-codex-turn-state"], undefined);
    assert.equal(handshakes.length, 2, "new loop does not discard a healthy socket");
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-token/);
  } finally {
    await gateway.stop(); for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve));
  }
});
