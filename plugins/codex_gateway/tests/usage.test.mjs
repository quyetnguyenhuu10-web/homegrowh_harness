import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCodexUsage, fetchCodexUsage, readCodexUsage, USAGE_URL } from "../dist/backend/plugin.public.mjs";
import { openCodexSetupPanel, closeCodexSetupPanel } from "../dist/backend/plugin.public.mjs";

const payload = { plan_type: "plus", rate_limit: { limit_reached: false,
  primary_window: { limit_window_seconds: 18000, used_percent: 25.5, reset_at: 2000000000 },
  secondary_window: { limit_window_seconds: 604800, used_percent: 80, reset_after_seconds: 3600 },
}, secret: "not-forwarded" };

test("usage maps windows by duration and only returns allowlisted quota fields", () => {
  const value = normalizeCodexUsage(payload, 1000);
  assert.deepEqual(value, { fetchedAt: 1000, plan: "plus", limitReached: false,
    fiveHour: { usedPercent: 25.5, remainingPercent: 74.5, resetsAt: 2000000000000 },
    weekly: { usedPercent: 80, remainingPercent: 20, resetsAt: 3601000 },
    windows: [
      { durationSeconds: 18000, usedPercent: 25.5, remainingPercent: 74.5, resetsAt: 2000000000000 },
      { durationSeconds: 604800, usedPercent: 80, remainingPercent: 20, resetsAt: 3601000 },
    ] });
  const swapped = structuredClone(payload);
  [swapped.rate_limit.primary_window, swapped.rate_limit.secondary_window] =
    [swapped.rate_limit.secondary_window, swapped.rate_limit.primary_window];
  assert.deepEqual(normalizeCodexUsage(swapped, 1000).windows, value.windows.toReversed());
  assert.deepEqual(normalizeCodexUsage(swapped, 1000).fiveHour, value.fiveHour);
  assert.deepEqual(normalizeCodexUsage(swapped, 1000).weekly, value.weekly);
});

test("Free account 30-day quota is retained instead of falsely showing no quota", () => {
  const free = { plan_type: "free", rate_limit: { allowed: true, limit_reached: false,
    primary_window: { limit_window_seconds: 2592000, used_percent: 2,
      reset_after_seconds: 2591414 }, secondary_window: null } };
  const result = normalizeCodexUsage(free, 1000);
  assert.equal(result.plan, "free");
  assert.equal(result.fiveHour, null);
  assert.equal(result.weekly, null);
  assert.deepEqual(result.windows, [{ durationSeconds: 2592000, usedPercent: 2,
    remainingPercent: 98, resetsAt: 2591415000 }]);
  assert.equal(result.limitReached, false);
});

test("missing or different quota windows are unavailable, never zero usage", () => {
  assert.equal(normalizeCodexUsage({ rate_limit: null }).fiveHour, null);
  assert.equal(normalizeCodexUsage({ rate_limit: { primary_window:
    { limit_window_seconds: 3600, used_percent: 0 } } }).fiveHour, null);
  assert.throws(() => normalizeCodexUsage({}), error => error.type === "protocol_error");
  for (const percent of [null, "12", -1, 101, NaN]) {
    const bad = structuredClone(payload); bad.rate_limit.primary_window.used_percent = percent;
    assert.throws(() => normalizeCodexUsage(bad), error => error.type === "protocol_error");
  }
  const full = structuredClone(payload);
  full.rate_limit.primary_window.used_percent = 100;
  full.rate_limit.limit_reached = true;
  assert.equal(normalizeCodexUsage(full).fiveHour.remainingPercent, 0);
  assert.equal(normalizeCodexUsage(full).limitReached, true);
});

test("gateway quota fetch uses the OAuth identity it owns and never returns secrets", async () => {
  let calls = 0;
  const options = { access: { token: "oauth-test-secret", accountId: "account-test" }, clock: () => 1000 };
  const result = await fetchCodexUsage({ ...options, fetchImpl: async (url, request) => {
    calls++; assert.equal(url, USAGE_URL); assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error"); assert.equal(request.body, undefined);
    assert.equal(request.headers.Authorization, "Bearer oauth-test-secret");
    assert.equal(request.headers["ChatGPT-Account-Id"], "account-test");
    return Response.json(payload);
  } });
  assert.equal(calls, 1);
  assert.equal(result.fiveHour.usedPercent, 25.5);
  assert.doesNotMatch(JSON.stringify(result), /secret|account-test/);
  for (const status of [401, 403, 429, 503]) {
    await assert.rejects(fetchCodexUsage({ ...options,
      fetchImpl: async () => new Response("private upstream body", { status }) }), error => {
      assert.equal(error.type, "http_error");
      assert.equal(error.data[0].status_code, status);
      assert.doesNotMatch(JSON.stringify(error), /secret|private upstream body|account-test/);
      return true;
    });
  }
  await assert.rejects(fetchCodexUsage({ ...options,
    fetchImpl: async () => new Response("not json") }), error => error.type === "protocol_error");
  await assert.rejects(fetchCodexUsage({ ...options,
    fetchImpl: async () => { throw new TypeError("fetch failed"); } }), error =>
    error.type === "network_error" && error.causes[0].message === "fetch failed");
});

test("Usage worker reads live gateway via authenticated local request, never reads OAuth snapshot", async () => {
  const key = "test-key-".repeat(8), accountId = "a".repeat(64);
  const result = normalizeCodexUsage(payload, 1000);
  let calls = 0;
  const value = await readCodexUsage({ key, accountId, port: 34567,
    fetchImpl: async (url, request) => {
      calls++;
      assert.equal(url, `http://127.0.0.1:34567/v1/usage?accountId=${accountId}`);
      assert.equal(request.method, "GET");
      assert.equal(request.headers.Authorization, "Bearer " + key);
      return Response.json({ value: result, error: null });
    } });
  assert.deepEqual(value, result);
  assert.equal(calls, 1);
  const upstream = { source: "codex_gateway", operation: "read_usage", type: "http_error",
    message: "Quota denied", data: [{ status_code: 401, body_redacted: true }], causes: [] };
  await assert.rejects(readCodexUsage({ key,
    fetchImpl: async () => Response.json({ value: null, error: upstream }, { status: 401 }) }),
  error => { assert.deepEqual(error, upstream); return true; });
  await assert.rejects(readCodexUsage({ key, accountId: "bad",
    fetchImpl: () => assert.fail("invalid account must not fetch") }),
  error => error.type === "validation_error");
});

test("no local gateway key means no request", async () => {
  await assert.rejects(readCodexUsage({ key: null,
    fetchImpl: () => assert.fail("must not fetch") }), error => error.type === "authentication_error");
});

test("panel owns unique instance URLs and close is idempotent", async () => {
  const first = await openCodexSetupPanel("usage-first", "http://127.0.0.1:12345");
  const second = await openCodexSetupPanel("usage-second", "http://127.0.0.1:12345");
  try {
    assert.notEqual(new URL(first.url).pathname, new URL(second.url).pathname);
    await assert.rejects(openCodexSetupPanel("usage-first", "http://127.0.0.1:12345"));
  } finally {
    await closeCodexSetupPanel("usage-first"); await closeCodexSetupPanel("usage-second");
  }
  assert.deepEqual(await closeCodexSetupPanel("usage-first"), { closed: true });
});

test("usage reads banked reset summary including zero without inferring unavailable counts", () => {
  for (const count of [0, 2, 10]) assert.equal(normalizeCodexUsage({ ...payload,
    rate_limit_reset_credits: { available_count: count } }).resetAvailableCount, count);
  for (const count of [undefined, null, "2", -1, 1.5]) assert.equal(normalizeCodexUsage({ ...payload,
    rate_limit_reset_credits: { available_count: count } }).resetAvailableCount, undefined);
});
