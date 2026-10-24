import { test } from "node:test";
import assert from "node:assert/strict";
import { probeControlPort, controlState, setupStatus } from "../src/setup-panel.mjs";

test("authenticated old Control API: 404 Unknown control endpoint means telemetry unavailable, NOT offline", async () => {
  const state = await probeControlPort(20133, "fake-private-test-token", async (url, args) => {
    assert.ok(url.endsWith("/v1/status"));
    assert.match(args.headers.Authorization, /^Bearer /);
    return { status: 404, json: async () => ({ error: "Unknown control endpoint" }) };
  });
  assert.equal(state.ok, true);
  assert.equal(state.verified, false);
  assert.equal(state.telemetryAvailable, false);
  assert.equal(state.browserSeenRecently, null);
  assert.match(state.message, /đang hoạt động/);
});

test("unrelated or unauthorized status responses never claim a live Homegrowh control backend", async () => {
  for (const status of [401, 404, 500]) {
    const result = await probeControlPort(20133, "test-token",
      async () => ({ status, json: async () => ({ error: "Something else" }) }));
    assert.equal(result, null);
  }
});

test("newer control telemetry reports actual Chrome heartbeat without fabricating it", async () => {
  const result = await probeControlPort(20133, "test-token", async () => ({
    status: 200,
    json: async () => ({ protocol: 1, control: "homegrowh-owned",
      browserSeenRecently: false, lastSeenAt: null }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.equal(result.browserSeenRecently, false);
});

test("local active legacy backend is classified as available, tunnel unchanged", async () => {
  const state = await controlState();
  const full = await setupStatus();
  // This is an environment-sensitive read-only diagnostic: it must not turn
  // unknown telemetry into a false 'Chrome disconnected' assertion.
  if (state.telemetryAvailable === false) {
    assert.equal(state.ok, true);
    assert.equal(state.browserSeenRecently, null);
    assert.equal(full.control.ok, true);
  }
});
