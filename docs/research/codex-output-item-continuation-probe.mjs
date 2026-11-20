// Local-only regression observation: item.done is richer than completed.output.
// No OAuth, public endpoint, or billed model request.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createGateway } from "../../plugins/codex_gateway/dist/backend/gateway.mjs";
const { WebSocketServer } = createRequire(new URL("../../plugins/codex_gateway/package.json", import.meta.url))("ws");
const key = "research-local-only-0123456789abcdef0123456789abcdef";
const user = { role: "user", content: "synthetic first turn" };
const reasoning = { type: "reasoning", id: "rs_mock_done", summary: [], encrypted_content: "mock-opaque-content" };
const nextUser = { role: "user", content: "synthetic second turn" };
const calls = [];
const server = createServer();
const wss = new WebSocketServer({ server });
wss.on("connection", socket => socket.on("message", raw => {
  const body = JSON.parse(raw.toString());
  if (body.generate === false) {
    socket.send(JSON.stringify({ type: "response.completed", response: { id: "mock-warm", output: [] } }));
    return;
  }
  calls.push(body);
  if (calls.length === 1) socket.send(JSON.stringify({ type: "response.output_item.done", output_index: 0, item: reasoning }));
  // Intentional supported shape: completed.output omits items already emitted.
  socket.send(JSON.stringify({ type: "response.completed", response: {
    id: `mock-response-${calls.length}`, status: "completed", output: [],
  } }));
}));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const gateway = createGateway({ apiKey: key, port: 0, websocketMode: "auto",
  websocketEndpoint: `ws://127.0.0.1:${server.address().port}`,
  credentialManager: {
    load: async () => null, status: () => ({ connected: true, activeAccountId: "mock-account" }),
    access: async () => ({ token: "mock-token", accountId: "mock-account" }),
  }, fetchImpl: async () => { throw new Error("Unexpected HTTP fallback"); },
});
try {
  const { endpoint } = await gateway.start();
  for (const input of [[user], [user, reasoning, nextUser]]) {
    const response = await fetch(endpoint + "?hh_conversation_id=research-output-items", {
      method: "POST", headers: { Authorization: key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-5.6-luna", input }), signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(calls.length, 2);
  console.log(JSON.stringify({
    continuesFromFirstResponse: calls[1].previous_response_id === "mock-response-1",
    secondDeltaTypes: calls[1].input.map(item => item.type ?? item.role),
    replaysAlreadyEmittedReasoningInDelta: calls[1].input.some(item => item.id === reasoning.id),
    expectedDeltaTypesWithCompleteBaseline: ["user"],
  }, null, 2));
} finally {
  await gateway.stop();
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => server.close(resolve));
}
