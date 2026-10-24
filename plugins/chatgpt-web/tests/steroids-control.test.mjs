import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { SteroidsControl } from "../src/steroids-control.mjs";

const ROOT = "D:\\mock-control-api";
const TOKEN = "T".repeat(43);
const HTTP = "http://127.0.0.1:45999";
const SID = "2026-10-20-a1b2c3";

function setup({ actions = false, missing = false, stale = false, extensionPresent = false } = {}) {
  const calls = [];
  const api = new SteroidsControl({ home: ROOT,
    readFileImpl: async path => {
      if (missing) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      if (path === join(ROOT, "endpoint.json")) return JSON.stringify({ protocol: 1, port: 45999, pid: 1234 });
      if (path === join(ROOT, "token")) return TOKEN + "\n";
      throw new Error("unexpected path");
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      assert.match(url, /^http:\/\/127\.0\.0\.1:45999\/v1\//);
      assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Origin, undefined);
      if (stale) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (url === `${HTTP}/v1/health`) return Response.json({ ok: true, protocol: 1, actions: { enabled: actions }, routes: ["/v1/sessions"] });
      if (url === `${HTTP}/v1/status`) return Response.json({ connection: { state: "connected" },
        bridge: { running: true, paired: true, present: extensionPresent, lastSeenAt: extensionPresent ? 12345 : null } });
      if (url === `${HTTP}/v1/sessions?limit=20`) return Response.json({ sessions: [{ id: SID }], total: 1 });
      if (url === `${HTTP}/v1/sessions/${SID}/events?from=0&limit=50`) {
        return Response.json({ events: [{ seq: 0, kind: "assistant_message", message: { text: "PONG" } }], total: 1 });
      }
      if (url === `${HTTP}/v1/sessions/${SID}?live=1`) return Response.json({ session: { id: SID }, live: { activeTurnId: null } });
      if (url === `${HTTP}/v1/inputs` && options.method === "GET") return Response.json({ inputs: [{ id: "test-input" }] });
      if (url === `${HTTP}/v1/inputs?limit=500`) return Response.json({ inputs: [
        { id: "8cfdd642-cb04-4b3c-80e2-f72426f49d28", state: "queued", delivery: "pending", sessionId: SID }], total: 1 });
      if (url === `${HTTP}/v1/inputs`) return Response.json({ input: { id: JSON.parse(options.body).id, sessionId: SID } });
      throw new Error("Unexpected request: " + url);
    },
  });
  return { api, calls };
}

test("official Control API auth/health/session/event routes are read-only and scoped to loopback", async () => {
  const { api, calls } = setup();
  assert.deepEqual(await api.status(), { connected: true, protocol: 1, actionsEnabled: false, routes: ["/v1/sessions"] });
  assert.equal((await api.sessions()).sessions[0].id, SID);
  assert.equal((await api.sessionEvents(SID)).events[0].kind, "assistant_message");
  assert.equal((await api.session(SID, { live: true })).session.id, SID);
  assert.equal((await api.inputs()).inputs[0].id, "test-input");
  assert.equal(calls.length, 5);
  assert.ok(calls.every(call => call.options.method === "GET"));
});

test("disabled Control API fails explicitly; neither token nor endpoint is guessed", async () => {
  const { api, calls } = setup({ missing: true });
  await assert.rejects(() => api.status(), e => e.source === "chatgpt-web"
    && e.operation === "connect" && e.type === "dependency_error" && /Settings/.test(e.message));
  assert.equal(calls.length, 0);
});

test("stale control API token preserves HTTP authorization failure", async () => {
  const { api } = setup({ stale: true });
  await assert.rejects(() => api.status(), e => e.type === "http_error" && e.data[0].status_code === 401);
});

test("external send is blocked without per-request approval and application actions", async () => {
  const { api, calls } = setup();
  await assert.rejects(() => api.sendInput({ text: "hello" }), e => e.type === "permission_denied");
  assert.equal(calls.length, 0);
  await assert.rejects(() => api.sendInput({ text: "hello", allowExternalSend: true }), e => e.type === "permission_denied");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${HTTP}/v1/health`);
});

test("approved external send targets COS session only, preserving original correlation ID", async () => {
  const { api, calls } = setup({ actions: true });
  const id = "8cfdd642-cb04-4b3c-80e2-f72426f49d28";
  const value = await api.sendInput({ sessionId: SID, text: "PONG", allowExternalSend: true, id });
  assert.equal(value.input.id, id);
  const sent = JSON.parse(calls.at(-1).options.body);
  assert.deepEqual(sent, { id, sessionId: SID, text: "PONG" });
  await assert.rejects(() => api.sessionEvents("../../secret"), e => e.type === "validation_error");
});

test("diagnostics prove connected tunnel alone is insufficient for queued browser delivery", async () => {
  const id = "8cfdd642-cb04-4b3c-80e2-f72426f49d28";
  const { api } = setup();
  const status = await api.transportStatus({ inputId: id });
  assert.equal(status.connection, "connected");
  assert.equal(status.browserBridge.paired, true);
  assert.equal(status.deliveryReady, false);
  assert.equal(status.blockingReason, "browser_extension_not_present");
  assert.deepEqual(status.input, { id, sessionId: SID, state: "queued", delivery: "pending", deliveredSessionId: null });
  const ready = await setup({ extensionPresent: true }).api.transportStatus();
  assert.equal(ready.deliveryReady, true);
  assert.equal(ready.blockingReason, null);
  await assert.rejects(() => api.transportStatus({ inputId: "not-a-uuid" }), e => e.type === "validation_error");
});
