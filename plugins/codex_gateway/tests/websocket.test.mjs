import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { createGateway } from "../dist/backend/plugin.public.mjs";
import { incrementalInputDecision } from "../dist/backend/websocket.mjs";

const KEY = "test-key-0123456789abcdef0123456789abcdef";
const credentials = {
  load: async () => null,
  status: () => ({ connected: true, activeAccountId: "account-test" }),
  access: async () => ({ token: "oauth-test", accountId: "account-test" }),
};

async function fixture(onRequest, {
  handshakeTurnState, onWebSocketDiagnostic, websocketIdlePingIntervalMs,
  websocketMaxConnectionAgeMs, websocketProbeTimeoutMs, websocketMode = "auto",
  onConnection, onWarmup, autoPong = true,
} = {}) {
  const httpServer = createServer();
  const wss = new WebSocketServer({ server: httpServer, autoPong });
  if (handshakeTurnState) wss.on("headers", headers => {
    headers.push(`x-codex-turn-state: ${handshakeTurnState}`);
  });
  const calls = [];
  const warmups = [];
  const sockets = [];
  let connects = 0;
  wss.on("connection", (socket, request) => {
    connects++;
    sockets.push(socket);
    onConnection?.(socket);
    assert.equal(request.headers.authorization, "Bearer oauth-test");
    assert.equal(request.headers["session-id"], "conversation-test");
    assert.equal(request.headers["thread-id"], "conversation-test");
    assert.equal(request.headers.session_id, undefined, "underscores are not header aliases");
    assert.equal(request.headers.thread_id, undefined);
    assert.equal(request.headers["x-client-request-id"], "conversation-test");
    assert.equal(request.headers["openai-beta"], "responses_websockets=2026-02-06");
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.generate === false) {
        warmups.push(message);
        if (onWarmup) { onWarmup(socket, message, warmups.length); return; }
        socket.send(JSON.stringify({ type: "response.completed", response: {
          id: "resp_warmup_" + warmups.length, output: [],
        } }));
        return;
      }
      calls.push(message);
      onRequest(socket, message, calls.length);
    });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const endpoint = `ws://127.0.0.1:${httpServer.address().port}`;
  const makeGateway = () => createGateway({ apiKey: KEY, port: 0,
    ...(websocketMode === null ? {} : { websocketMode }),
    credentialManager: credentials, websocketEndpoint: endpoint,
    onWebSocketDiagnostic, websocketIdlePingIntervalMs, websocketMaxConnectionAgeMs,
    websocketProbeTimeoutMs,
    fetchImpl: async () => { throw new Error("Unexpected HTTP upstream fallback"); },
  });
  let gateway = makeGateway();
  let local = await gateway.start();
  return {
    wss, httpServer, calls, warmups, sockets,
    connections: () => connects,
    async restart() {
      await gateway.stop();
      gateway = makeGateway();
      local = await gateway.start();
    },
    async send(input, conversation = "conversation-test", additions = {}, signal) {
      const response = await fetch(local.endpoint + "?hh_conversation_id=" + conversation, { signal,
        method: "POST",
        headers: { Authorization: KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-6.1-sol", input,
          reasoning: { effort: "medium" }, ...additions }),
      });
      const raw = await response.text();
      return { status: response.status, raw,
        events: raw.split("\n").filter(line => line.startsWith("data: "))
          .map(line => JSON.parse(line.slice(6))) };
    },
    async stop() {
      await gateway.stop();
      wss.close();
      await new Promise(resolve => httpServer.close(resolve));
    },
  };
}

const question = { role: "user", content: [{ type: "input_text", text: "Read a file" }] };

test("Codex Gateway supports explicit WebSocket transport opt-in", async () => {
  const saved = process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
  process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT = "websocket";
  let fx;
  try {
    fx = await fixture((socket, _request, index) => {
      socket.send(JSON.stringify({ type: "response.completed", response: {
        id: `resp_${index}`, output: [],
      } }));
    }, { websocketMode: null });
  } finally {
    if (saved === undefined) delete process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
    else process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT = saved;
  }
  try {
    const result = await fx.send([question]);
    assert.equal(result.status, 200);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.warmups.length, 1);
    assert.equal(fx.connections(), 1);
  } finally { await fx.stop(); }
});

const functionCall = { type: "function_call", id: "fc_server_1", call_id: "call_1",
  name: "Execute", arguments: '{"calls":[]}' };

test("idle WebSocket sends control pings without model requests and keeps continuation alive", async () => {
  let pings = 0;
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  }, {
    websocketIdlePingIntervalMs: 15,
    onConnection: socket => socket.on("ping", () => { pings++; }),
  });
  try {
    assert.equal((await fx.send([question])).status, 200);
    await new Promise(resolve => setTimeout(resolve, 85));
    assert.ok(pings >= 2, "Gateway should keep the idle upstream WebSocket active");
    assert.equal(fx.calls.length, 1, "control pings must not create model requests");
    const nextUser = { role: "user", content: "Continue after idle" };
    assert.equal((await fx.send([question, nextUser])).status, 200);
    assert.equal(fx.connections(), 1, "idle interval must preserve the same socket");
    assert.equal(fx.calls[1].previous_response_id, "resp_1");
    assert.deepEqual(fx.calls[1].input, [nextUser]);
  } finally { await fx.stop(); }
});

test("reusing an OPEN socket requires a fresh pong before the next model request", async () => {
  let pings = 0;
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  }, { onConnection: socket => socket.on("ping", () => { pings++; }) });
  try {
    assert.equal((await fx.send([question])).status, 200);
    assert.equal(pings, 0, "initial handshake confirms a freshly opened socket");
    const next = { role: "user", content: "One more" };
    assert.equal((await fx.send([question, next])).status, 200);
    assert.equal(pings, 1, "preflight ping is sent before reusing the socket");
    assert.equal(fx.connections(), 1);
    assert.equal(fx.calls[1].previous_response_id, "resp_1");
  } finally { await fx.stop(); }
});

test("an OPEN socket without a pong is replaced before generation", async () => {
  let pings = 0;
  const diagnostics = [];
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  }, {
    autoPong: false, websocketProbeTimeoutMs: 30,
    onConnection: socket => socket.on("ping", () => { pings++; }),
    onWebSocketDiagnostic: event => diagnostics.push(event),
  });
  try {
    assert.equal((await fx.send([question])).status, 200);
    const result = { type: "function_call_output", call_id: "call_1", output: "Done" };
    assert.equal((await fx.send([question, functionCall, result])).status, 200);
    assert.equal(pings, 1, "unresponsive peer received a liveness probe");
    assert.equal(fx.connections(), 2, "replace the dead connection before generation");
    assert.equal(fx.warmups.length, 2);
    assert.equal(fx.calls.length, 2, "do not replay an earlier generation");
    assert.deepEqual(fx.warmups[1].input.slice(-3), [question, functionCall, result]);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
    assert.ok(diagnostics.some(x => x.event === "connection_retired"
      && x.reason === "socket_probe_failed"));
  } finally { await fx.stop(); }
});

test("a delayed or unrelated pong does not pass the next request's liveness probe", async () => {
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  }, {
    autoPong: false, websocketProbeTimeoutMs: 30,
    onConnection: socket => socket.on("ping", () => {
      socket.pong(Buffer.from("stale-pong"));
    }),
  });
  try {
    assert.equal((await fx.send([question])).status, 200);
    assert.equal((await fx.send([question, { role: "user", content: "Again" }])).status, 200);
    assert.equal(fx.connections(), 2, "only a pong with the current probe nonce is valid");
    assert.equal(fx.calls.length, 2);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
  } finally { await fx.stop(); }
});

test("cancel during liveness probe releases the request owner without model replay", async () => {
  const sawPing = Promise.withResolvers();
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  }, {
    autoPong: false, websocketProbeTimeoutMs: 100,
    onConnection: socket => socket.on("ping", () => sawPing.resolve()),
  });
  const controller = new AbortController();
  try {
    assert.equal((await fx.send([question])).status, 200);
    const interrupted = fx.send([question, { role: "user", content: "Aborted" }],
      "conversation-test", {}, controller.signal);
    const rejected = assert.rejects(interrupted, error => error.name === "AbortError");
    await sawPing.promise;
    controller.abort();
    await rejected;
    assert.equal(fx.calls.length, 1, "cancel before generation cannot replay an old request");
    assert.equal((await fx.send([question, { role: "user", content: "New attempt" }])).status, 200);
    assert.equal(fx.connections(), 2);
    assert.equal(fx.calls.length, 2);
  } finally { controller.abort(); await fx.stop(); }
});

test("WebSocket rotates an aging connection before generation without replaying prior requests", async () => {
  const diagnostics = [];
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  }, {
    // Short limit only in this test; production uses a 30-minute limit.
    websocketMaxConnectionAgeMs: 25,
    onWebSocketDiagnostic: event => diagnostics.push(event),
  });
  try {
    assert.equal((await fx.send([question])).status, 200);
    assert.equal(fx.connections(), 1);
    await new Promise(resolve => setTimeout(resolve, 55));
    const result = { type: "function_call_output", call_id: "call_1", output: "Done" };
    assert.equal((await fx.send([question, functionCall, result])).status, 200);
    assert.equal(fx.connections(), 2, "replace the old socket before starting generation");
    assert.equal(fx.warmups.length, 2, "establish a fresh prefix exactly once");
    assert.equal(fx.calls.length, 2, "the first generation must never be replayed");
    assert.deepEqual(fx.warmups[1].input.slice(-3), [question, functionCall, result]);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
    assert.deepEqual(fx.calls[1].input, [], "use only the new socket's warmup baseline");
    assert.ok(diagnostics.some(x => x.event === "connection_retired"
      && x.reason === "connection_age_limit"));
  } finally { await fx.stop(); }
});

test("provider 60-minute WebSocket limit is delivered unchanged, never replayed", async () => {
  const diagnostics = [];
  const fx = await fixture((socket, _request, index) => {
    if (index === 1) {
      socket.send(JSON.stringify({ type: "response.created", response: { id: "resp_started" } }));
      socket.send(JSON.stringify({ type: "response.output_item.done", item: nativeReasoning }));
      socket.send(JSON.stringify({ type: "error", status: 400, error: {
        code: "websocket_connection_limit_reached", type: "invalid_request_error",
        message: "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.",
      } }));
      return;
    }
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  }, { onWebSocketDiagnostic: event => diagnostics.push(event) });
  try {
    const first = await fx.send([question]);
    assert.equal(first.events.at(-1).type, "error");
    assert.equal(first.events.at(-1).error.code, "websocket_connection_limit_reached");
    assert.equal(fx.calls.length, 1, "a potentially generated response is never replayed");
    assert.ok(diagnostics.some(x => x.event === "connection_retired"
      && x.reason === "provider_connection_limit_reached"));

    const second = await fx.send([question, { role: "user", content: "Retry explicitly" }]);
    assert.equal(second.events.at(-1).type, "response.completed");
    assert.equal(fx.connections(), 2, "next explicit call opens a new socket");
    assert.equal(fx.warmups.length, 2);
    assert.equal(fx.calls.length, 2);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
  } finally { await fx.stop(); }
});

test("Codex WebSocket streams SSE downstream and reuses only an exact incremental suffix", async () => {
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.created", response: { id: `resp_${index}` } }));
    socket.send(JSON.stringify({ type: "response.metadata", headers: {
      "x-codex-turn-state": `server-token-${index}`,
    } }));
    socket.send(JSON.stringify({ type: "response.output_text.delta", delta: `part${index}` }));
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  });
  try {
    const first = await fx.send([question]);
    assert.equal(first.status, 200);
    assert.deepEqual(first.events.map(e => e.type),
      ["response.created", "response.metadata", "response.output_text.delta", "response.completed"]);
    assert.equal(fx.calls[0].type, "response.create");
    assert.equal(fx.warmups.length, 1);
    assert.equal(fx.warmups[0].generate, false);
    assert.equal(fx.warmups[0].previous_response_id, null);
    assert.equal(fx.warmups[0].input[0].type, "additional_tools");
    assert.equal(fx.calls[0].previous_response_id, "resp_warmup_1");
    assert.equal(fx.calls[0].store, false);
    assert.equal(fx.calls[0].stream, true);
    assert.deepEqual(fx.calls[0].input, [], "warmup carries the initial full history");

    const second = await fx.send([question, functionCall,
      { type: "function_call_output", call_id: "call_1", output: "Done" }]);
    assert.equal(second.status, 200);
    assert.equal(fx.connections(), 1, "reuse the same authenticated WebSocket");
    assert.equal(fx.calls[1].previous_response_id, "resp_1");
    assert.equal(fx.calls[1].client_metadata["x-codex-turn-state"], "server-token-1",
      "only replay the server-issued token within the current turn");
    assert.deepEqual(fx.calls[1].input,
      [{ type: "function_call_output", call_id: "call_1", output: "Done" }],
      "only unseen history is sent upstream");

    const third = await fx.send([{ role: "user", content: "Unrelated branch" }]);
    assert.equal(third.status, 200);
    assert.equal(fx.connections(), 1, "a new user turn does not close the conversation socket");
    assert.equal(fx.calls[2].previous_response_id, null);
    assert.equal(fx.calls[2].client_metadata?.["x-codex-turn-state"], undefined);
    assert.equal(fx.calls[2].input.at(-1).content, "Unrelated branch");
  } finally { await fx.stop(); }
});

test("Codex WebSocket recovers missing predecessor using full DSL-generated history", async () => {
  const fx = await fixture((socket, request, index) => {
    if (index === 2) {
      assert.equal(request.previous_response_id, "resp_1");
      socket.send(JSON.stringify({ type: "error", error: { code: "previous_response_not_found" } }));
      return;
    }
    socket.send(JSON.stringify({ type: "response.created", response: { id: `resp_${index}` } }));
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  });
  try {
    await fx.send([question]);
    const result = await fx.send([question, functionCall,
      { type: "function_call_output", call_id: "call_1", output: "ok" }]);
    assert.equal(result.status, 200);
    assert.deepEqual(result.events.map(x => x.type), ["response.created", "response.completed"]);
    assert.equal(fx.calls.length, 3);
    assert.equal(fx.calls[2].previous_response_id, null);
    assert.equal(fx.calls[2].input.length, 4, "restarts with full replay, not a second delta");
  } finally { await fx.stop(); }
});

test("Codex handshake turn-state has priority over later response metadata", async () => {
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.metadata", headers: {
      "x-codex-turn-state": "later-token",
    } }));
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  }, { handshakeTurnState: "upgrade-token" });
  try {
    await fx.send([question]);
    await fx.send([question, functionCall,
      { type: "function_call_output", call_id: "call_1", output: "ok" }]);
    assert.equal(fx.calls[0].client_metadata["x-codex-turn-state"], "upgrade-token");
    assert.equal(fx.calls[1].client_metadata["x-codex-turn-state"], "upgrade-token");
  } finally { await fx.stop(); }
});

test("Codex native metadata refreshes turn-scoped routing after a new Session V2", async () => {
  const nextUser = { role: "user", content: [{ type: "input_text", text: "Continue" }] };
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "codex.response.metadata",
      headers: { "x-codex-turn-state": `native-turn-${index}` } }));
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 2 ? [functionCall] : [],
    } }));
  });
  try {
    await fx.send([question]);
    await fx.send([question, nextUser]);
    await fx.send([question, nextUser, functionCall,
      { type: "function_call_output", call_id: "call_1", output: "read" }]);
    assert.equal(fx.connections(), 1, "reuse one physical socket across Session V2 sends");
    assert.equal(fx.calls[1].client_metadata?.["x-codex-turn-state"], undefined,
      "never carry the previous user's turn-state across turns");
    assert.equal(fx.calls[2].client_metadata?.["x-codex-turn-state"], "native-turn-2",
      "forward the token issued for the new turn in codex.response.metadata");
    assert.equal(fx.calls[2].previous_response_id, "resp_2");
  } finally { await fx.stop(); }
});

test("idle peer close preserves conversation state and reconnects with full input like Codex", async () => {
  const diagnostics = [];
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  }, { onWebSocketDiagnostic: event => diagnostics.push(event) });
  try {
    const toolResult = { type: "function_call_output", call_id: "call_1", output: "ok" };
    const history = [question, functionCall, toolResult];
    await fx.send([question]);
    fx.sockets[0].close(1000, "idle");
    await once(fx.sockets[0], "close");

    await fx.send(history);
    assert.equal(fx.connections(), 2, "only the physical socket is replaced");
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2",
      "a fresh socket continues only its own warmup, never an old response ID");
    assert.deepEqual(fx.calls[1].input, [],
      "generation reuses the restored history from the warmup");
    assert.deepEqual(fx.warmups[1].input, [
      ...fx.warmups[0].input.slice(0, -1), ...history,
    ], "full DSL history is prewarmed on the new socket");
    assert.ok(diagnostics.some(event => event.event === "prewarm_started"
      && event.reason === "connection_closed"),
    "the conversation's previous request survives the idle close");

    const nextUser = { role: "user", content: "More" };
    await fx.send([...history, nextUser]);
    assert.equal(fx.connections(), 2, "healthy reconnected socket is retained");
    assert.equal(fx.calls[2].previous_response_id, "resp_2");
    assert.deepEqual(fx.calls[2].input, [nextUser],
      "a new socket resumes incremental input after its own full baseline");
  } finally { await fx.stop(); }
});

test("fresh Gateway after app restart sends full stable prefix then resumes incremental input", async () => {
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  });
  const params = { instructions: "Persisted instructions", tools: [
    { type: "function", name: "read", parameters: { type: "object",
      properties: { path: { type: "string" } } } },
  ] };
  try {
    const initial = await fx.send([question], "conversation-test", params);
    assert.equal(initial.status, 200);
    const original = fx.calls[0];
    assert.equal(original.previous_response_id, "resp_warmup_1");

    await fx.restart(); // New transport and empty in-memory continuation state.
    const result = { type: "function_call_output", call_id: "call_1", output: "ok" };
    const nextUser = { role: "user", content: "Resume this conversation" };
    const history = [question, functionCall, result, nextUser];
    const resumed = await fx.send(history, "conversation-test", params);
    assert.equal(resumed.status, 200);
    assert.equal(fx.connections(), 2);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2",
      "a process restart continues only from its newly created warmup response");
    assert.equal(fx.calls[1].prompt_cache_key, original.prompt_cache_key);
    assert.equal(fx.warmups[1].previous_response_id, null);
    assert.deepEqual(fx.warmups[1].input.slice(0, 2), fx.warmups[0].input.slice(0, 2),
      "new process recreates the exact same tool and developer prefix");
    assert.deepEqual(fx.warmups[1].input.slice(2), history,
      "the resumed warmup sends the complete history without dropping items");
    assert.deepEqual(fx.calls[1].input, [],
      "generation resumes from the warmup without resending the restored history");

    const followup = { role: "user", content: "One more question" };
    await fx.send([...history, followup], "conversation-test", params);
    assert.equal(fx.calls[2].previous_response_id, "resp_2");
    assert.deepEqual(fx.calls[2].input, [followup],
      "the newly opened socket uses delta after its initial full request");
  } finally { await fx.stop(); }
});

test("rejected WebSocket prewarm fails closed without generating or leaking synthetic events", async () => {
  const fx = await fixture(() => {
    throw new Error("No generation should run after a rejected prewarm");
  }, { onWarmup: socket => socket.send(JSON.stringify({
    type: "error", error: { code: "unsupported", message: "generate=false unavailable" },
  })) });
  try {
    const result = await fx.send([question]);
    assert.notEqual(result.status, 200);
    assert.equal(fx.warmups.length, 1);
    assert.equal(fx.calls.length, 0, "a failed prewarm must not initiate inference");
    assert.doesNotMatch(result.raw, /resp_warmup_/);
    assert.match(result.raw, /generate=false unavailable/);
  } finally { await fx.stop(); }
});

test("prewarm token usage is traced separately from generation with no prompt data", async () => {
  const diagnostics = [];
  const fx = await fixture((socket) => socket.send(JSON.stringify({
    type: "response.completed", response: {
      id: "resp_generated", output: [], usage: {
        input_tokens: 7, input_tokens_details: { cached_tokens: 6 },
      },
    },
  })), {
    onWebSocketDiagnostic: event => diagnostics.push(event),
    onWarmup: socket => socket.send(JSON.stringify({
      type: "response.completed", response: {
        id: "resp_warm", output: [], usage: {
          input_tokens: 4000, input_tokens_details: { cached_tokens: 3000 },
        },
      },
    })),
  });
  try {
    const result = await fx.send([question]);
    assert.equal(result.status, 200);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].previous_response_id, "resp_warm");
    assert.deepEqual(diagnostics.filter(x => x.event === "prewarm_cache_usage")
      .map(x => [x.inputTokens, x.cachedTokens]), [[4000, 3000]]);
    assert.deepEqual(diagnostics.filter(x => x.event === "cache_usage")
      .map(x => [x.inputTokens, x.cachedTokens]), [[7, 6]]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /Read a file/);
  } finally { await fx.stop(); }
});

test("WebSocket connection failure falls back to HTTP before sending any model request", async () => {
  const closed = createServer((_req, res) => { res.writeHead(426); res.end("upgrade unavailable"); });
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const upstream = [];
  const gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "auto",
    credentialManager: credentials,
    websocketEndpoint: `ws://127.0.0.1:${closed.address().port}`,
    fetchImpl: async (_url, options) => {
      upstream.push(options);
      return new Response('data: {"type":"response.completed"}\n\n',
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const local = await gateway.start();
  try {
    for (let i = 0; i < 2; i++) {
      const response = await fetch(local.endpoint + "?hh_conversation_id=conversation-test", {
        method: "POST", headers: { Authorization: KEY },
        body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "Hello" }),
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /response.completed/);
    }
    assert.equal(upstream.length, 2);
  } finally {
    await gateway.stop();
    await new Promise(resolve => closed.close(resolve));
  }
});

test("Broken in-flight WebSocket reports an error without replaying through HTTP", async () => {
  const fx = await fixture((socket) => {
    socket.send(JSON.stringify({ type: "response.created", response: { id: "resp_incomplete" } }));
    socket.close(1011, "server failure");
  });
  try {
    const result = await fx.send([question]);
    assert.equal(result.status, 200);
    assert.equal(result.events.at(-1).type, "error");
    assert.match(result.events.at(-1).error.message, /closed during response/);
    assert.equal(fx.calls.length, 1, "one upstream model request only");
  } finally { await fx.stop(); }
});

test("Concurrent requests for one conversation cannot race during WebSocket handshake", async () => {
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fx = await fixture(async (socket, _request, index) => {
    received.resolve();
    await release.promise;
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  });
  try {
    const first = fx.send([question]);
    await received.promise;
    const second = await fx.send([question]);
    assert.equal(second.status, 409);
    assert.equal(fx.calls.length, 1, "no duplicate upstream inference");
    release.resolve();
    assert.equal((await first).status, 200);
  } finally {
    release.resolve();
    await fx.stop();
  }
});

test("metadata from a new Session V2 does not disable a valid delta across user turns", async () => {
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  });
  try {
    await fx.send([question], "conversation-test", { client_metadata: { source: "turn-one" } });
    const nextUser = { role: "user", content: [{ type: "input_text", text: "Continue" }] };
    const replayed = { ...functionCall,
      internal_chat_message_metadata_passthrough: { turn_id: "turn-one" } };
    await fx.send([question, replayed, nextUser], "conversation-test",
      { client_metadata: { source: "turn-two" } });
    assert.equal(fx.connections(), 1);
    assert.equal(fx.calls[1].previous_response_id, "resp_1");
    assert.deepEqual(fx.calls[1].input, [nextUser],
      "native output metadata must not force full history resend");
    assert.equal(fx.calls[1].client_metadata.source, "turn-two");
  } finally { await fx.stop(); }
});

const nativeReasoning = { type: "reasoning", id: "rs_native", summary: [],
  encrypted_content: "opaque-test-reasoning" };
const nativeAssistant = { type: "message", id: "msg_native", role: "assistant", phase: "final",
  content: [{ type: "output_text", text: "Done" }], status: "completed" };

for (const scenario of [
  { name: "empty terminal output", done: [
    { output_index: 0, item: nativeReasoning }, { output_index: 1, item: functionCall },
  ], terminal: [], baseline: [nativeReasoning, functionCall] },
  { name: "terminal omits opaque fields", done: [{ output_index: 0, item: nativeReasoning }],
    terminal: [{ type: "reasoning", id: nativeReasoning.id, summary: [] }], baseline: [nativeReasoning] },
  { name: "partial terminal and out-of-order indexed items", done: [
    { output_index: 1, item: nativeAssistant }, { output_index: 0, item: nativeReasoning },
  ], terminal: [nativeAssistant], baseline: [nativeReasoning, nativeAssistant] },
  { name: "items without output_index", done: [
    { item: nativeReasoning }, { item: functionCall },
  ], terminal: [functionCall], baseline: [nativeReasoning, functionCall] },
  { name: "terminal fills a missing done item", done: [{ output_index: 1, item: functionCall }],
    terminal: [nativeReasoning, functionCall], baseline: [nativeReasoning, functionCall] },
  { name: "repeated item identity is not duplicated", done: [
    { item: nativeReasoning }, { item: nativeReasoning }, { item: functionCall },
  ], terminal: [], baseline: [nativeReasoning, functionCall] },
]) {
  test(`snapshot continuation preserves ${scenario.name}`, async () => {
    const fx = await fixture((socket, _request, index) => {
      if (index === 1) for (const done of scenario.done)
        socket.send(JSON.stringify({ type: "response.output_item.done", ...done }));
      socket.send(JSON.stringify({ type: "response.completed", response: {
        id: `resp_${index}`, status: "completed", output: index === 1 ? scenario.terminal : [],
      } }));
    });
    try {
      const first = await fx.send([question]);
      assert.equal(first.status, 200);
      assert.deepEqual(first.events.filter(event => event.type === "response.output_item.done"),
        scenario.done.map(done => ({ type: "response.output_item.done", ...done })),
        "native downstream events must remain unchanged");
      assert.deepEqual(first.events.at(-1).response.output, scenario.terminal,
        "reconciling the gateway baseline must not rewrite the terminal event");
      const result = { type: "function_call_output", call_id: "call_1", output: "Read complete" };
      const suffix = scenario.baseline.some(item => item.type === "function_call")
        ? [result] : [{ role: "user", content: "Next user turn" }];
      assert.equal((await fx.send([question, ...scenario.baseline, ...suffix])).status, 200);
      assert.equal(fx.connections(), 1);
      assert.equal(fx.calls[1].previous_response_id, "resp_1");
      assert.deepEqual(fx.calls[1].input, suffix, "never replay predecessor output in a delta");
      // A third request must extend the full reconstructed request, not the old delta.
      const nextUser = { role: "user", content: "Continue again" };
      await fx.send([question, ...scenario.baseline, ...suffix, nextUser]);
      assert.equal(fx.calls[2].previous_response_id, "resp_2");
      assert.deepEqual(fx.calls[2].input, [nextUser]);
    } finally { await fx.stop(); }
  });
}

test("snapshot continuation refuses a baseline with missing output positions", async () => {
  const fx = await fixture((socket, _request, index) => {
    if (index === 1) socket.send(JSON.stringify({ type: "response.output_item.done",
      output_index: 2, item: nativeAssistant }));
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  });
  try {
    await fx.send([question]);
    const history = [question, nativeReasoning, functionCall, nativeAssistant,
      { role: "user", content: "Continue" }];
    await fx.send(history);
    assert.equal(fx.calls[1].previous_response_id, null, "do not guess missing baseline items");
    assert.deepEqual(fx.calls[1].input.slice(1), history);
    assert.equal(fx.connections(), 1, "an unavailable baseline need not close a healthy socket");
  } finally { await fx.stop(); }
});

for (const terminal of ["response.failed", "response.incomplete", "error"]) {
  test(`snapshot continuation never commits output from ${terminal}`, async () => {
    const fx = await fixture((socket, _request, index) => {
      if (index === 1) {
        socket.send(JSON.stringify({ type: "response.output_item.done", item: nativeReasoning }));
        socket.send(JSON.stringify({ type: terminal, error: { message: "synthetic failure" } }));
      } else socket.send(JSON.stringify({ type: "response.completed", response: {
        id: `resp_${index}`, output: [],
      } }));
    });
    try {
      const first = await fx.send([question]);
      assert.equal(first.events.at(-1).type, terminal);
      await fx.send([question, { role: "user", content: "Retry without failed output" }]);
      assert.equal(fx.connections(), 2);
      assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
      assert.equal(fx.warmups[1].previous_response_id, null);
      assert.ok(!fx.warmups[1].input.some(item => item.id === nativeReasoning.id));
    } finally { await fx.stop(); }
  });
}

for (const scenario of [
  { name: "conflicting indexed identities", done: [
    { output_index: 0, item: nativeReasoning }, { output_index: 0, item: nativeAssistant },
  ] },
  { name: "negative index", done: [{ output_index: -1, item: nativeReasoning }] },
  { name: "oversized index", done: [{ output_index: 4096, item: nativeReasoning }] },
  { name: "malformed item", done: [{ output_index: 0, item: null }] },
]) {
  test(`snapshot continuation sends full input for ${scenario.name}`, async () => {
    const fx = await fixture((socket, _request, index) => {
      if (index === 1) for (const done of scenario.done)
        socket.send(JSON.stringify({ type: "response.output_item.done", ...done }));
      socket.send(JSON.stringify({ type: "response.completed", response: {
        id: `resp_${index}`, output: [],
      } }));
    });
    try {
      await fx.send([question]);
      const history = [question, nativeReasoning, { role: "user", content: "Continue" }];
      await fx.send(history);
      assert.equal(fx.calls[1].previous_response_id, null);
      assert.deepEqual(fx.calls[1].input.slice(1), history);
    } finally { await fx.stop(); }
  });
}

test("snapshot continuation discards canceled output before the next request", { timeout: 10000 }, async () => {
  const received = Promise.withResolvers();
  const retired = Promise.withResolvers();
  const controller = new AbortController();
  const fx = await fixture((socket, _request, index) => {
    if (index === 1) {
      socket.send(JSON.stringify({ type: "response.output_item.done", item: nativeReasoning }));
      received.resolve(); // Deliberately do not complete this response.
    } else socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: [],
    } }));
  }, { onWebSocketDiagnostic: event => {
    if (event.event === "connection_retired" && event.reason === "request_cancelled") retired.resolve();
  } });
  try {
    const first = fx.send([question], "conversation-test", {}, controller.signal);
    const rejected = assert.rejects(first, error => error.name === "AbortError");
    await received.promise;
    controller.abort();
    await rejected;
    await retired.promise;
    await fx.send([question, { role: "user", content: "After cancel" }]);
    assert.equal(fx.connections(), 2);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
    assert.ok(!fx.warmups[1].input.some(item => item.id === nativeReasoning.id));
  } finally { controller.abort(); await fx.stop(); }
});

test("snapshot continuation does not retry after output even without response.created", async () => {
  const fx = await fixture((socket) => {
    socket.send(JSON.stringify({ type: "response.output_item.done", item: nativeReasoning }));
    socket.send(JSON.stringify({ type: "error", error: { code: "previous_response_not_found" } }));
  });
  try {
    const result = await fx.send([question]);
    assert.equal(result.events.at(-1).type, "error");
    assert.equal(fx.calls.length, 1, "never replay a request which already produced output");
  } finally { await fx.stop(); }
});

test("prewarm with streamed output fails closed even if terminal output is empty", async () => {
  const fx = await fixture(() => { throw new Error("Must not generate after invalid prewarm"); }, {
    onWarmup: socket => {
      socket.send(JSON.stringify({ type: "response.output_item.done", item: nativeReasoning }));
      socket.send(JSON.stringify({ type: "response.completed", response: { id: "bad_warm", output: [] } }));
    },
  });
  try {
    const result = await fx.send([question]);
    assert.notEqual(result.status, 200);
    assert.equal(fx.calls.length, 0);
    assert.match(result.raw, /unexpectedly generated output/);
    assert.doesNotMatch(result.raw, /opaque-test-reasoning/);
  } finally { await fx.stop(); }
});

test("snapshot continuation rejects a terminal status that is not completed", async () => {
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, status: index === 1 ? "incomplete" : "completed", output: [],
    } }));
  });
  try {
    const first = await fx.send([question]);
    assert.equal(first.events.at(-1).type, "error");
    assert.match(first.events.at(-1).error.message, /valid output snapshot/);
    await fx.send([question]);
    assert.equal(fx.connections(), 2);
    assert.equal(fx.calls[1].previous_response_id, "resp_warmup_2");
  } finally { await fx.stop(); }
});

test("continuation rejects changed model/tool/reasoning and changed actual tool results", () => {
  const prior = { model: "gpt-6.1-sol", prompt_cache_key: "conversation-test",
    tools: null, reasoning: { effort: "medium" },
    input: [{ role: "user", content: "read" }] };
  const result = { id: "resp_first", output: [
    { type: "function_call_output", call_id: "call_1", output: "first" },
  ] };
  const extended = { ...prior, input: [...prior.input, ...result.output,
    { role: "user", content: "next" }] };
  assert.equal(incrementalInputDecision(prior, result, extended).reason, "incremental");
  assert.equal(incrementalInputDecision(prior, result, { ...extended,
    reasoning: { effort: "high" } }).reason, "request_properties_changed");
  assert.equal(incrementalInputDecision(prior, result, { ...extended,
    model: "gpt-5.6-sol" }).reason, "request_properties_changed");
  assert.equal(incrementalInputDecision(prior, result, { ...extended,
    input: [prior.input[0], { ...result.output[0], output: "changed" }, extended.input[2]] }).reason,
  "input_mismatch");
});

test("opt-in diagnostics explain full vs delta without including any prompt payload", async () => {
  const diagnostics = [];
  const fx = await fixture((socket, _request, index) => {
    socket.send(JSON.stringify({ type: "response.completed", response: {
      id: `resp_${index}`, output: index === 1 ? [functionCall] : [],
    } }));
  }, { onWebSocketDiagnostic: event => diagnostics.push(event) });
  try {
    await fx.send([question]);
    await fx.send([question, functionCall,
      { type: "function_call_output", call_id: "call_1", output: "secret-output" }]);
    assert.deepEqual(diagnostics.filter(x => x.event === "continuation")
      .map(x => [x.mode, x.reason]),
    [["incremental", "incremental"], ["incremental", "incremental"]]);
    assert.equal(diagnostics.filter(x => x.event === "prewarm_completed").length, 1);
    assert.equal(diagnostics.filter(x => x.event === "connection_opened").length, 1);
    assert.doesNotMatch(JSON.stringify(diagnostics), /secret-output|Read a file/);
  } finally { await fx.stop(); }
});
