import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAccountId, sealCredentials, openCredentials,
} from "../dist/backend/gateway.mjs";
import { createCredentialManager } from "../dist/backend/plugin.public.mjs";

const KEY = "test-key-0123456789abcdef0123456789abcdef";
function idToken(accountId) {
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  return "header." + payload + ".signature";
}

test("OAuth token encrypted at rest; wrong key fails closed", () => {
  const encrypted = sealCredentials({ accessToken: "sensitive_token" }, KEY);
  assert.equal(encrypted.includes("sensitive_token"), false);
  assert.equal(openCredentials(encrypted, KEY).accessToken, "sensitive_token");
  assert.throws(() => openCredentials(encrypted, KEY + "changed"));
  assert.equal(getAccountId(idToken("account_123")), "account_123");
});

test("OAuth refresh is serialized and persists rotated refresh token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-codex-test-"));
  let now = 10_000;
  let requests = 0;
  const fetchImpl = async (_url, options) => {
    requests += 1;
    assert.equal(JSON.parse(options.body).refresh_token, "refresh_1");
    await new Promise(resolve => setTimeout(resolve, 5));
    return new Response(JSON.stringify({
      access_token: "access_2", refresh_token: "refresh_2", expires_in: 3600,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const manager = createCredentialManager({
      localApiKey: KEY, dataDir: dir, fetchImpl, clock: () => now,
    });
    await manager.saveTokens({
      access_token: "access_1", refresh_token: "refresh_1",
      id_token: idToken("account_1"), expires_in: 1,
    });
    const [account] = manager.status().accounts;
    assert.equal(manager.status().activeAccountId, null, "OAuth login alone never connects");
    await manager.selectAccount(account.id);
    const result = await Promise.all([manager.access(), manager.access(), manager.access()]);
    assert.equal(requests, 1);
    assert.deepEqual(result.map(x => x.token), ["access_2", "access_2", "access_2"]);
    const reopened = createCredentialManager({ localApiKey: KEY, dataDir: dir, fetchImpl, clock: () => now });
    assert.equal((await reopened.load()).account_id, "account_1");
    assert.equal((await reopened.access()).token, "access_2");
    assert.equal(requests, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
