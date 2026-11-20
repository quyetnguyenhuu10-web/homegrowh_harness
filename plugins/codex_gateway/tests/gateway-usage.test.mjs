import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX } from "../dist/backend/plugin.public.mjs";
import { createGateway, createCredentialManager } from "../dist/backend/plugin.public.mjs";
import { readCodexUsage, readOwnedCodexUsage, USAGE_URL } from "../dist/backend/plugin.public.mjs";

const KEY = "usage-owner-test-key-with-at-least-32-chars";
const idToken = id => "header." + Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: id },
})).toString("base64url") + ".signature";
const quota = { plan_type: "plus", rate_limit: {
  primary_window: { limit_window_seconds: 18000, used_percent: 30 },
} };
const isLoopbackDenied = error => error?.code === "EACCES" ||
  error?.data?.some(item => item?.code === "EACCES") ||
  error?.causes?.some(isLoopbackDenied) || (error?.cause && isLoopbackDenied(error.cause));

test("Usage shares gateway OAuth owner: expired token refreshed once for concurrent requests", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "codex-gateway-quota-"));
  let refreshes = 0, quotas = 0;
  try {
    const manager = createCredentialManager({ localApiKey: KEY, dataDir,
      clock: () => 1000, fetchImpl: async (url, options) => {
        assert.equal(url, CODEX.tokenUrl);
        assert.equal(JSON.parse(options.body).refresh_token, "refresh-1");
        refreshes++;
        return Response.json({ access_token: "fresh-token", refresh_token: "refresh-2",
          expires_in: 3600 });
      } });
    await manager.saveTokens({ access_token: "stale-token", refresh_token: "refresh-1",
      id_token: idToken("account-test"), expires_in: 1 });
    const savedAccount = manager.status().accounts[0];
    assert.equal(manager.status().activeAccountId, null, "OAuth registration does not automatically connect");
    await manager.selectAccount(savedAccount.id);
    const selected = manager.status().activeAccountId;
    const fetchImpl = async (url, options) => {
      assert.equal(url, USAGE_URL);
      assert.equal(options.headers.Authorization, "Bearer fresh-token");
      assert.equal(options.headers["ChatGPT-Account-Id"], "account-test");
      quotas++;
      return Response.json(quota);
    };
    const [first, second] = await Promise.all([
      readOwnedCodexUsage({ credentialManager: manager, accountId: selected, fetchImpl }),
      readOwnedCodexUsage({ credentialManager: manager, accountId: selected, fetchImpl }),
    ]);
    assert.equal(first.fiveHour.usedPercent, 30);
    assert.equal(second.fiveHour.usedPercent, 30);
    assert.equal(refreshes, 1, "gateway serializes OAuth refresh");
    assert.equal(quotas, 2, "one upstream quota fetch per request");
    assert.equal((await manager.access(selected)).token, "fresh-token");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("gateway exposes authenticated Usage endpoint and rejects malformed account IDs", async t => {
  let gateway, quotas = 0;
  const selected = "a".repeat(64);
  try {
    gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "off",
      credentialManager: {
        load: async () => null,
        status: () => ({ connected: true, activeAccountId: selected }),
        access: async id => {
          assert.equal(id, selected);
          return { token: "fresh-token", accountId: "account-test" };
        },
      },
      fetchImpl: async (url, options) => {
        assert.equal(url, USAGE_URL);
        assert.equal(options.headers.Authorization, "Bearer fresh-token");
        quotas++;
        return Response.json(quota);
      },
    });
    let started;
    try { started = await gateway.start(); }
    catch (cause) {
      if (isLoopbackDenied(cause)) { t.skip("Sandbox blocks loopback TCP listeners"); return; }
      throw cause;
    }
    const port = Number(new URL(started.endpoint).port);
    let value;
    try { value = await readCodexUsage({ key: KEY, port, accountId: selected }); }
    catch (cause) {
      if (isLoopbackDenied(cause)) { t.skip("Sandbox blocks loopback TCP connections"); return; }
      throw cause;
    }
    assert.equal(value.fiveHour.usedPercent, 30);
    assert.equal(quotas, 1);
    const denied = await fetch(`http://127.0.0.1:${port}/v1/usage`);
    assert.equal(denied.status, 401);
    const malformed = await fetch(`http://127.0.0.1:${port}/v1/usage?accountId=bad`, {
      headers: { Authorization: "Bearer " + KEY },
    });
    assert.equal(malformed.status, 400);
    assert.equal(quotas, 1);
  } finally { if (gateway) await gateway.stop(); }
});
