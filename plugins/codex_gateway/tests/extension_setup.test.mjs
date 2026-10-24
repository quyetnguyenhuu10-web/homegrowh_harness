import { test } from "node:test";
import assert from "node:assert/strict";
import { extensionModels } from "../src/models.mjs";
import { probeCodexGateway, testCodexResponse } from "../src/setup-service.mjs";
import { plugin } from "../src/index.mjs";

test("Codex extension is the sole owner of seven in-memory models; no persisted catalog write", async () => {
  const first = await plugin.invoke({ api: 13, input: {} });
  assert.equal(first.error, null);
  assert.deepEqual(first.value, extensionModels());
  assert.equal(first.value.length, 7);
  assert.ok(first.value.every(model => model.model_id.startsWith("codex/")));
  assert.equal((await plugin.invoke({ api: 14, input: {} })).pluginId, "codex-gateway");
});

test("read-only probe verifies legacy live Gateway without sending a prompt or changing OAuth", async () => {
  let calls = 0;
  const value = await probeCodexGateway({ key: "a".repeat(40), fetchImpl: async (url, options) => {
    calls++;
    assert.match(url, /127\.0\.0\.1:20128\/v1\/responses$/);
    assert.equal(options.method, "GET");
    return Response.json({ error: { message: "Unknown endpoint" } }, { status: 404 });
  } });
  assert.deepEqual({ running: value.running, verified: value.verified }, { running: true, verified: true });
  assert.equal(calls, 1);
});

test("Codex smoke test only marks a complete Responses stream successful", async () => {
  const fetchImpl = async (_url, options) => {
    assert.equal(options.method, "POST");
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, "codex/gpt-5.6-sol");
    assert.equal(payload.store, false);
    assert.deepEqual(payload.tools, []);
    return new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  assert.equal((await testCodexResponse({ key: "a".repeat(40), fetchImpl })).ok, true);
  const failed = await testCodexResponse({ key: "a".repeat(40),
    fetchImpl: async () => new Response('data: {"type":"response.failed"}\n\n',
      { status: 200 }) });
  assert.equal(failed.ok, false);
});

test("Codex smoke test never reports an upstream error as success", async () => {
  const status = await testCodexResponse({ key: "a".repeat(40),
    fetchImpl: async () => Response.json({ error: "Unavailable" }, { status: 503 }) });
  assert.equal(status.ok, false);
  assert.match(status.message, /503/);
});
