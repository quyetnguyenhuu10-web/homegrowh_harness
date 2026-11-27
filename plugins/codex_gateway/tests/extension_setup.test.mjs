import { test } from "node:test";
import assert from "node:assert/strict";
import { extensionModels } from "../dist/backend/websocket.mjs";
import { probeCodexGateway, testCodexResponse } from "../dist/setup-local-key.mjs";
import { createCodexApplication } from "../dist/backend/plugin.public.mjs";

test("Codex extension owns eight in-memory models including the compaction test alias", async () => {
  const plugin = createCodexApplication({ runAction: async () => null });
  const first = await plugin.request("extension_models", {});
  assert.equal(first.error, null);
  assert.deepEqual(first.value, extensionModels());
  assert.equal(first.value.length, 8);
  assert.ok(first.value.every(model => model.model_id.startsWith("codex/")));
  assert.equal((await plugin.request("describe", {})).pluginId, "codex-gateway");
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

test("a stopped local Gateway is a normal status, not an error banner", async () => {
  const refusal = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:20128"), {
      code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 20128,
    }),
  });
  const value = await probeCodexGateway({ key: "a".repeat(40), fetchImpl: async () => { throw refusal; } });
  assert.equal(value.running, false);
  assert.equal(value.verified, false);
  assert.deepEqual(value.errors, []);
});

test("unexpected probe transport errors remain visible", async () => {
  const denied = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect EACCES 127.0.0.1:20128"), { code: "EACCES" }),
  });
  const value = await probeCodexGateway({ key: "a".repeat(40), fetchImpl: async () => { throw denied; } });
  assert.equal(value.running, false);
  assert.equal(value.errors.length, 1);
  assert.equal(value.errors[0].operation, "probe_gateway");
  assert.equal(value.errors[0].causes[0].data[0].code, "EACCES");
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
