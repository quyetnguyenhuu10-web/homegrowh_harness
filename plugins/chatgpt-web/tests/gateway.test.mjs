import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../src/engine.mjs";
import { createGateway, createSseTerminal } from "../src/gateway.mjs";
import { loopbackOrigin } from "../src/config.mjs";
import { withBrowserTurnIdentity } from "../src/identity.mjs";

function fakeEngine() {
  const requests = [];
  const mockFetch = async (url, options = {}) => {
    requests.push({ url, ...options });
    if (url.endsWith("/healthz")) return Response.json({ service: "codex-chatgpt-web", status: "ok",
      version: "6.1.12", mode: "browser-only", accepting_turns: true });
    if (url.endsWith("/v1/models")) return Response.json({ object: "list", data: [
      { id: "chatgpt-web/gpt-6-sol", object: "model" },
      { id: "chatgpt-web/gpt-5.6-sol", object: "model" },
      { id: "gpt-6.1-sol", object: "model" }, // native passthrough must NOT be surfaced
    ] });
    const body = JSON.parse(options.body.toString());
    assert.equal(body.model, "chatgpt-web/gpt-6-sol");
    assert.equal(options.headers.Authorization, undefined);
    return new Response('event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"tool1","name":"Shell","arguments":"{}"}}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  };
  return { requests, mockFetch, engine: createEngine({ fetchImpl: mockFetch }) };
}

test("only strict localhost origin allowed", () => {
  assert.equal(loopbackOrigin("http://127.0.0.1:17841"), "http://127.0.0.1:17841");
  assert.throws(() => loopbackOrigin("https://chatgpt.com"), /loopback/);
  assert.throws(() => loopbackOrigin("http://127.0.0.1:17841/evil"), /loopback/);
  assert.throws(() => loopbackOrigin("http://user:pass@localhost:17841"), /loopback/);
});

test("engine must prove identity, mode, readiness and selected Web catalog", async () => {
  const { engine } = fakeEngine();
  assert.equal((await engine.health()).mode, "browser-only");
  assert.deepEqual((await engine.models()).map(m => m.id), ["chatgpt-web/gpt-6-sol", "chatgpt-web/gpt-5.6-sol"]);
  const fake = createEngine({ fetchImpl: async () => Response.json({ status: "ok", service: "other", mode: "full", accepting_turns: true }) });
  await assert.rejects(() => fake.health(), /not a ready/);
});

test("provider requires credential, rejects native model passthrough, forwards raw SSE and models", async () => {
  const { engine, mockFetch, requests } = fakeEngine();
  const key = "a".repeat(43);
  const gateway = createGateway({ engine, localKey: key, port: 0, fetchImpl: mockFetch });
  const start = await gateway.start();
  try {
    assert.equal(start.upstream.mode, "browser-only");
    const req = { model: "chatgpt-web/gpt-6-sol", stream: true,
      input: [ { role: "user", content: [{ type: "input_text", text: "hello" }] } ],
      tools: [{ type: "function", name: "Shell", description: "Run shell", parameters: { type: "object", properties: {} } }],
      reasoning: { effort: "medium" } };
    const noAuth = await fetch(start.endpoint, { method: "POST", body: JSON.stringify(req) });
    assert.equal(noAuth.status, 401);
    const bad = await fetch(start.endpoint, { method: "POST", headers: { Authorization: "Bearer " + key },
      body: JSON.stringify({ ...req, model: "gpt-6.1-sol" }) });
    assert.equal(bad.status, 400);
    const notStreaming = await fetch(start.endpoint, { method: "POST", headers: { Authorization: "Bearer " + key },
      body: JSON.stringify({ ...req, stream: false }) });
    assert.equal(notStreaming.status, 400);
    const models = await fetch(start.endpoint.replace("/responses", "/models"),
      { headers: { Authorization: "Bearer " + key } });
    const catalog = await models.json();
    assert.equal(catalog.data.length, 2);
    const result = await fetch(start.endpoint, { method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify(req) });
    assert.equal(result.status, 200);
    const output = await result.text();
    assert.match(output, /response\.output_item\.added/);
    assert.match(output, /response\.completed/);
    assert.equal(requests.filter(entry => entry.url.endsWith("/v1/responses")).length, 1);
    const forwarded = JSON.parse(requests.find(entry => entry.url.endsWith("/v1/responses")).body.toString());
    assert.deepEqual(forwarded.tools, req.tools);
    assert.deepEqual(forwarded.input[0].content, req.input[0].content);
    assert.equal(forwarded.input[0].type, "message");
    assert.equal(typeof forwarded.input[0].id, "string");
    assert.equal(forwarded.input[0].internal_chat_message_metadata_passthrough.turn_id,
      JSON.parse(forwarded.client_metadata["x-codex-turn-metadata"]).turn_id);
  } finally { await gateway.stop(); }
  assert.equal(gateway.status().running, false);
});

test("compatibility turn ID remains stable through the same Session V2 tool loop", () => {
  const key = "c".repeat(43);
  const instructions = "Help with programming";
  const history = [
    { role: "user", content: "old message" },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "new request" },
  ];
  const base = { model: "chatgpt-web/gpt-6-sol", instructions, stream: true, input: history };
  const initial = withBrowserTurnIdentity(base, key);
  const tools = withBrowserTurnIdentity({ ...base, input: [
    ...history,
    { type: "function_call", name: "Shell", call_id: "call1", arguments: "{}" },
    { type: "function_call_output", call_id: "call1", output: "ok" },
  ] }, key);
  const earlierId = JSON.parse(initial.client_metadata["x-codex-turn-metadata"]).turn_id;
  assert.equal(JSON.parse(tools.client_metadata["x-codex-turn-metadata"]).turn_id, earlierId);
  assert.equal(initial.input[2].id, tools.input[2].id);
  assert.equal(history[2].id, undefined); // never mutate canonical history
  const later = withBrowserTurnIdentity({ ...base, input: [...history,
    { role: "assistant", content: "answer" }, { role: "user", content: "another request" },
  ] }, key);
  assert.notEqual(JSON.parse(later.client_metadata["x-codex-turn-metadata"]).turn_id, earlierId);
  assert.throws(() => withBrowserTurnIdentity({ model: base.model, input: [] }, key), /canonical user instruction/);
  assert.throws(() => withBrowserTurnIdentity({ ...base, input: [
    { type: "message", role: "user", id: "user_supplied", content: "request" },
  ] }, key), /Unowned user message identity/);
});

test("SSE terminal framing does not accept DONE or an incomplete stream as success", () => {
  const tracker = createSseTerminal();
  for (const byte of Buffer.from('event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"✦"}\r\n\r\ndata: [DONE]\r\n\r\n')) {
    tracker.feed(Buffer.from([byte]));
  }
  assert.equal(tracker.terminal, null);
  tracker.feed(Buffer.from('event: response.failed\ndata: {"type":"response.failed"}\n\n'));
  assert.equal(tracker.terminal, "response.failed");
});

test("bridge fail closed if upstream SSE ends with no response.completed", async () => {
  const { engine } = fakeEngine();
  const key = "b".repeat(43);
  const bridge = createGateway({ engine, localKey: key, port: 0,
    fetchImpl: async () => new Response('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n',
      { headers: { "Content-Type": "text/event-stream" } }),
  });
  const started = await bridge.start();
  try {
    await assert.rejects(async () => {
      const result = await fetch(started.endpoint, { method: "POST", headers: { Authorization: "Bearer " + key },
        body: JSON.stringify({ model: "chatgpt-web/gpt-6-sol", input: "hi", stream: true }) });
      await result.text();
    });
  } finally { await bridge.stop(); }
});
