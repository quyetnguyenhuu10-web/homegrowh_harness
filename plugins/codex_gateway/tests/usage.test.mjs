import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCodexUsage, readCodexUsage, USAGE_URL } from "../src/usage.mjs";
import { sealCredentials } from "../src/credentials.mjs";
import { openCodexSetupPanel, closeCodexSetupPanel } from "../src/setup-panel.mjs";

const payload = { plan_type: "plus", rate_limit: { limit_reached: false,
  primary_window: { limit_window_seconds: 18000, used_percent: 25.5, reset_at: 2000000000 },
  secondary_window: { limit_window_seconds: 604800, used_percent: 80, reset_after_seconds: 3600 },
}, secret: "not-forwarded" };

test("usage maps windows by duration and only returns allowlisted quota fields", () => {
  const value = normalizeCodexUsage(payload, 1000);
  assert.deepEqual(value, { fetchedAt: 1000, plan: "plus", limitReached: false,
    fiveHour: { usedPercent: 25.5, remainingPercent: 74.5, resetsAt: 2000000000000 },
    weekly: { usedPercent: 80, remainingPercent: 20, resetsAt: 3601000 } });
  const swapped = structuredClone(payload);
  [swapped.rate_limit.primary_window, swapped.rate_limit.secondary_window] =
    [swapped.rate_limit.secondary_window, swapped.rate_limit.primary_window];
  assert.deepEqual(normalizeCodexUsage(swapped, 1000), value);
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

test("usage uses encrypted OAuth identity for exactly one GET; never refreshes or writes credentials", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "codex-usage-"));
  const key = "test-key-".repeat(8);
  const encrypted = sealCredentials({ accessToken: "oauth-test-secret", accountId: "account-test",
    refreshToken: "refresh-test-secret", expiresAt: 1 }, key);
  await writeFile(join(dataDir, "oauth.enc.json"), encrypted);
  try {
    let calls = 0;
    const result = await readCodexUsage({ dataDir, key, clock: () => 1000,
      fetchImpl: async (url, options) => {
        calls++; assert.equal(url, USAGE_URL); assert.equal(options.method, "GET");
        assert.equal(options.redirect, "error"); assert.equal(options.body, undefined);
        assert.equal(options.headers.Authorization, "Bearer oauth-test-secret");
        assert.equal(options.headers["ChatGPT-Account-Id"], "account-test");
        return Response.json(payload);
      } });
    assert.equal(calls, 1);
    assert.equal(result.fiveHour.usedPercent, 25.5);
    assert.doesNotMatch(JSON.stringify(result), /secret|account-test/);
    const { readFile } = await import("node:fs/promises");
    assert.equal(await readFile(join(dataDir, "oauth.enc.json"), "utf8"), encrypted);
    for (const status of [401, 403, 429, 503]) {
      await assert.rejects(readCodexUsage({ dataDir, key,
        fetchImpl: async () => new Response("private upstream body", { status }) }), error => {
        assert.equal(error.type, "http_error");
        assert.equal(error.data[0].status_code, status);
        assert.doesNotMatch(JSON.stringify(error), /secret|private upstream body|account-test/);
        return true;
      });
    }
    await assert.rejects(readCodexUsage({ dataDir, key,
      fetchImpl: async () => new Response("not json") }), error => error.type === "protocol_error");
    await assert.rejects(readCodexUsage({ dataDir, key,
      fetchImpl: async () => { throw new TypeError("fetch failed"); } }), error =>
      error.type === "network_error" && error.causes[0].message === "fetch failed");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("no local key means no upstream request", async () => {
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
