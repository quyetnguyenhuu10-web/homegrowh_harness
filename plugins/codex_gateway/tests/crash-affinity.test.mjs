import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { createGateway } from "../dist/backend/plugin.public.mjs";
import { createCodexWebSocketTransport } from "../dist/backend/websocket.mjs";
import { identifyLitePrefix, serializeCodexWire, toCodexRequest } from "../dist/backend/websocket.mjs";

const KEY = "crash-tests-0123456789abcdef0123456789abcdef";
const endpoint = "wss://chatgpt.com/backend-api/codex/responses";
const firstUser = { role: "user", content: "Inspect the project" };
const nextUser = { role: "user", content: "Continue after error" };
const answer = { type: "message", id: "msg_crash_test", role: "assistant", phase: "final",
  content: [{ type: "output_text", text: "A" }] };
const wire = input => identifyLitePrefix(toCodexRequest({ model: "codex/gpt-6.1-sol",
  instructions: "Stable base instructions", reasoning: { effort: "medium" }, input }), "crash-conversation");

async function fixture(onRequest) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const handshakes = [], warmups = [], calls = [], sockets = [], diagnostics = [];
  wss.on("headers", headers => {
    headers.push("Set-Cookie: __oailb=stable-route; Path=/backend-api; Max-Age=3600; Secure; HttpOnly");
    headers.push("Set-Cookie: __cflb=stable-edge; Path=/; Secure; HttpOnly");
    headers.push("Set-Cookie: chatgpt_session=never-store; Path=/; Secure; HttpOnly");
    headers.push(`x-codex-turn-state: handshake-${handshakes.length + 1}`);
  });
  wss.on("connection", (socket, request) => {
    sockets.push(socket); handshakes.push(request.headers);
    socket.on("message", raw => {
      const body = JSON.parse(raw.toString());
      if (body.generate === false) {
        warmups.push(body);
        socket.send(JSON.stringify({ type: "response.completed", response: {
          id: `warm-${warmups.length}`, output: [],
        } }));
      } else { calls.push(body); onRequest(socket, body, calls.length); }
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const local = `ws://127.0.0.1:${server.address().port}`;
  // Keep the real WS wire/upgrade, but intercept dialing so no public DNS/TLS,
  // credential or provider call is made. Cookie scope remains the declared URL.
  class LocalWebSocket extends WebSocket {
    constructor(url, options) { assert.equal(url, endpoint); super(local, options); }
  }
  let account = "account-a";
  const gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "auto", websocketEndpoint: endpoint,
    WebSocketClass: LocalWebSocket, onWebSocketDiagnostic: event => diagnostics.push(event),
    credentialManager: { load: async () => null,
      status: () => ({ connected: true, activeAccountId: account }),
      access: async () => ({ token: "mock-token", accountId: account }) },
    fetchImpl: async () => { throw new Error("No HTTP fallback allowed"); },
  });
  const { endpoint: localEndpoint } = await gateway.start();
  return { handshakes, calls, warmups, sockets, diagnostics, LocalWebSocket,
    switchAccount(value) { account = value; },
    async send(input) {
      const response = await fetch(localEndpoint + "?hh_conversation_id=crash-conversation", {
        method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-6.1-sol", instructions: "Stable base instructions",
          reasoning: { effort: "medium" }, input }), signal: AbortSignal.timeout(10000),
      });
      return { status: response.status, events: (await response.text()).split("\n")
        .filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))) };
    },
    async stop() { await gateway.stop(); for (const s of wss.clients) s.terminate();
      await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve)); },
  };
}
const complete = (socket, id, output = []) => socket.send(JSON.stringify({
  type: "response.completed", response: { id, status: "completed", output },
}));

for (const failure of ["socket_crash", "response.failed", "response.incomplete", "error"]) {
  test(`crash safety: ${failure} preserves stable prefix and account affinity without replaying routing cookies`, async () => {
    const fx = await fixture((socket, _body, index) => {
      if (index === 1) complete(socket, "first-complete", [answer]);
      else if (index === 2) {
        socket.send(JSON.stringify({ type: "codex.response.metadata",
          headers: { "x-codex-turn-state": "request-turn-2" } }), () => {
          if (failure === "socket_crash") socket.terminate();
          else socket.send(JSON.stringify({ type: failure, error: { message: "synthetic provider error" } }));
        });
      } else complete(socket, "retry-complete");
    });
    try {
      await fx.send([firstUser]);
      const history = [firstUser, answer, nextUser];
      const failed = await fx.send(history);
      assert.ok(failed.status === 502 || failed.events.some(event => event.type === "error" || event.type === failure));
      await fx.send(history); // Caller retry, not an implicit model replay.
      assert.equal(fx.handshakes.length, 2);
      assert.equal(fx.handshakes[1].cookie, undefined,
        "WebSocket reconnect must not replay upstream routing cookies");
      for (const headers of fx.handshakes) {
        assert.equal(headers["session-id"], "crash-conversation");
        assert.equal(headers["thread-id"], "crash-conversation");
        assert.doesNotMatch(headers.cookie ?? "", /chatgpt_session|never-store/);
      }
      assert.equal(serializeCodexWire(fx.warmups[0].input.slice(0, 2)),
        serializeCodexWire(fx.warmups[1].input.slice(0, 2)));
      assert.deepEqual(fx.warmups[1].input, wire(history).input,
        "recovery sends the original caller history, not a crash-specific rewritten prefix");
      assert.equal(fx.warmups[1].prompt_cache_key, fx.warmups[0].prompt_cache_key);
      assert.equal(fx.warmups[1].previous_response_id, null, "dead sockets do not own durable predecessors");
      assert.equal(fx.calls[2].previous_response_id, "warm-2");
      assert.equal(fx.warmups[1].client_metadata["x-codex-turn-state"], "request-turn-2",
        "retry within this visible user turn preserves its routing token across reconnect");
      assert.equal(fx.calls.length, 3, "one generation per caller request, no hidden retry");
      const opened = fx.diagnostics.filter(event => event.event === "connection_opened");
      assert.equal("routingPinReused" in opened[1], false);
      assert.equal(opened[1].turnRoutingReused, true);
      assert.doesNotMatch(JSON.stringify(fx.diagnostics), /stable-route|stable-edge|request-turn-2|never-store/);
    } finally { await fx.stop(); }
  });
}

test("crash safety: auth-owner change resets turn routing without cookies", async () => {
  const fx = await fixture((socket, _body, index) => complete(socket, `resp-${index}`));
  try {
    await fx.send([firstUser]); fx.switchAccount("account-b"); await fx.send([firstUser]);
    assert.equal(fx.handshakes.length, 2);
    assert.equal(fx.handshakes[1].cookie, undefined);
    assert.equal(fx.calls[1].client_metadata["x-codex-turn-state"], "handshake-2");
  } finally { await fx.stop(); }
});

test("crash safety: a new user turn does not replay cookies or the old turn token", async () => {
  const fx = await fixture((socket, _body, index) => complete(socket, `resp-${index}`));
  try {
    await fx.send([firstUser]); fx.sockets[0].terminate(); await once(fx.sockets[0], "close");
    await fx.send([firstUser, nextUser]);
    assert.equal(fx.handshakes[1].cookie, undefined);
    assert.equal(fx.calls[1].client_metadata["x-codex-turn-state"], "handshake-2");
  } finally { await fx.stop(); }
});

test("crash safety: completed upstream state survives a local delivery failure", async () => {
  const fx = await fixture((socket, _body, index) => complete(socket, `complete-${index}`, index === 1 ? [answer] : []));
  const transport = createCodexWebSocketTransport({ endpoint, WebSocketClass: fx.LocalWebSocket });
  const localError = new Error("synthetic local consumer crash at completed delivery");
  const signal = new AbortController();
  try {
    await assert.rejects(transport.stream({ sessionId: "crash-conversation", owner: "direct-account",
      headers: { "session-id": "crash-conversation" }, payload: wire([firstUser]), signal: signal.signal,
      emit: async event => { if (event.type === "response.completed") { signal.abort(); throw localError; } },
    }), error => error === localError);
    await transport.stream({ sessionId: "crash-conversation", owner: "direct-account",
      headers: { "session-id": "crash-conversation" }, payload: wire([firstUser, answer, nextUser]),
      signal: new AbortController().signal, emit: async () => {},
    });
    assert.equal(fx.handshakes.length, 1, "completed transport must not be retired for local delivery failure");
    assert.equal(fx.calls[1].previous_response_id, "complete-1");
    assert.deepEqual(fx.calls[1].input, [nextUser]);
    assert.equal(fx.warmups.length, 1);
  } finally { transport.stop(); await fx.stop(); }
});


test("crash safety: interrupted local stream keeps turn state without cookie replay or unfinished predecessor", async () => {
  const fx = await fixture((socket, _body, index) => {
    if (index === 1) socket.send(JSON.stringify({ type: "response.created", response: { id: "unfinished" } }));
    else complete(socket, "after-abort");
  });
  const transport = createCodexWebSocketTransport({ endpoint, WebSocketClass: fx.LocalWebSocket });
  const controller = new AbortController();
  try {
    await assert.rejects(transport.stream({ sessionId: "crash-conversation", owner: "direct-account",
      headers: { "session-id": "crash-conversation" }, payload: wire([firstUser]), signal: controller.signal,
      emit: async event => { if (event.type === "response.created") controller.abort(); },
    }), error => error.name === "AbortError");
    await transport.stream({ sessionId: "crash-conversation", owner: "direct-account",
      headers: { "session-id": "crash-conversation" }, payload: wire([firstUser]),
      signal: new AbortController().signal, emit: async () => {},
    });
    assert.equal(fx.handshakes.length, 2);
    assert.equal(fx.handshakes[1].cookie, undefined);
    assert.equal(fx.calls[1].previous_response_id, "warm-2");
    assert.equal(fx.calls[1].client_metadata["x-codex-turn-state"], "handshake-1");
    assert.deepEqual(fx.warmups[1].input, fx.warmups[0].input);
  } finally { transport.stop(); await fx.stop(); }
});

test("crash safety: completed local delivery failure cannot force dropped history into a retry", async () => {
  const fx = await fixture((socket, _body, index) => complete(socket, `complete-${index}`, [answer]));
  const transport = createCodexWebSocketTransport({ endpoint, WebSocketClass: fx.LocalWebSocket });
  const localError = new Error("local history receiver crashed");
  try {
    await assert.rejects(transport.stream({ sessionId: "crash-conversation", owner: "direct-account",
      headers: { "session-id": "crash-conversation" }, payload: wire([firstUser]),
      signal: new AbortController().signal,
      emit: async event => { if (event.type === "response.completed") throw localError; },
    }), error => error === localError);
    await transport.stream({ sessionId: "crash-conversation", owner: "direct-account",
      headers: { "session-id": "crash-conversation" }, payload: wire([firstUser]),
      signal: new AbortController().signal, emit: async () => {},
    });
    assert.equal(fx.handshakes.length, 1);
    assert.equal(fx.warmups.length, 1);
    assert.equal(fx.calls[1].previous_response_id, null, "do not add undelivered output to the caller history");
    assert.deepEqual(fx.calls[1].input, wire([firstUser]).input);
  } finally { transport.stop(); await fx.stop(); }
});
