import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealCredentials } from "../dist/backend/gateway.mjs";
import { createCredentialManager } from "../dist/backend/plugin.public.mjs";
import { readCodexUsage } from "../dist/backend/plugin.public.mjs";

const KEY = "Codex-vault-test-key-with-minimum-32-characters";
function idToken(accountId, email) {
  return "header." + Buffer.from(JSON.stringify({ email,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url") + ".signature";
}
const tokens = (id, email) => ({
  access_token: "access-" + id, refresh_token: "refresh-" + id,
  id_token: idToken(id, email), expires_in: 3600,
});
test("OAuth vault keeps multiple accounts and explicit selection persists without overwriting legacy login", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-codex-multi-"));
  const legacy = sealCredentials({
    accessToken: "access-account-a", refreshToken: "refresh-account-a",
    accountId: "account-a", expiresAt: Date.now() + 3600_000,
  }, KEY);
  try {
    await writeFile(join(dir, "oauth.enc.json"), legacy);
    const manager = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await manager.load();
    assert.equal(manager.status().accounts.length, 1);
    assert.equal(manager.status().account_id, "account-a");
    await manager.saveTokens(tokens("account-b", "account-b@example.test"));
    assert.equal(manager.status().accounts.length, 2);
    assert.equal(manager.status().account_id, "account-a",
      "a new login never replaces the active account automatically");
    assert.equal(await readFile(join(dir, "oauth.enc.json"), "utf8"), legacy);
    const b = manager.status().accounts.find(account => account.label === "account-b@example.test");
    assert.ok(b); assert.equal(b.selected, false);
    await manager.selectAccount(b.id);
    assert.equal(manager.status().account_id, "account-b");
    const restarted = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await restarted.load();
    assert.equal(restarted.status().account_id, "account-b");
    assert.equal(restarted.status().accounts.length, 2);
    assert.equal((await restarted.access()).token, "access-account-b");
    assert.ok((await readdir(join(dir, "accounts"))).includes("selected.json"));
    await assert.rejects(restarted.selectAccount("c".repeat(64)), error => error.message === "Unknown Codex account");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("new accounts remain disconnected until manual Connect; labels and deletion persist across restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-codex-multi-manual-"));
  try {
    const manager = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await manager.saveTokens(tokens("account-a", "a@example.test"));
    await manager.saveTokens(tokens("account-b", "b@example.test"));
    assert.equal(manager.status().activeAccountId, null);
    assert.equal(manager.status().connected, false);
    const [a, b] = manager.status().accounts;
    await manager.renameAccount(a.id, "Công việc");
    await manager.selectAccount(a.id);
    const restarted = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await restarted.load();
    assert.equal(restarted.status().accounts.find(item => item.id === a.id).label, "Công việc");
    assert.equal(restarted.status().activeAccountId, a.id);
    assert.equal((await restarted.access()).token, "access-account-a");
    await restarted.removeAccount(a.id);
    const disconnected = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await disconnected.load();
    assert.equal(disconnected.status().activeAccountId, null, "deletion cannot auto-select account B");
    assert.equal(disconnected.status().accounts.length, 1);
    await disconnected.selectAccount(b.id);
    const selectedB = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await selectedB.load();
    assert.equal((await selectedB.access()).token, "access-account-b");
    await selectedB.disconnectAccount();
    const disconnectedAgain = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await disconnectedAgain.load();
    assert.equal(disconnectedAgain.status().activeAccountId, null);
    assert.equal(disconnectedAgain.status().accounts.length, 1, "Disconnect retains token vault");
    await disconnectedAgain.selectAccount(b.id);
    assert.equal((await disconnectedAgain.access()).token, "access-account-b");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("removing a legacy OAuth account cannot restore it on restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-codex-multi-legacy-"));
  try {
    await writeFile(join(dir, "oauth.enc.json"), sealCredentials({
      accessToken: "old", refreshToken: "old-refresh", accountId: "legacy-id",
      expiresAt: Date.now() + 3600_000,
    }, KEY));
    const manager = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await manager.load();
    assert.equal(manager.status().accounts.length, 1);
    await manager.removeAccount(manager.status().activeAccountId);
    const restarted = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await restarted.load();
    assert.equal(restarted.status().accounts.length, 0);
    assert.equal(restarted.status().activeAccountId, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("usage forwards exact account selection to the OAuth-owning gateway without switching accounts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-codex-multi-usage-"));
  try {
    const manager = createCredentialManager({ localApiKey: KEY, dataDir: dir });
    await manager.saveTokens(tokens("account-a", "a@example.test"));
    await manager.saveTokens(tokens("account-b", "b@example.test"));
    const [a, b] = manager.status().accounts;
    await manager.selectAccount(a.id);
    let fetched = 0;
    const read = id => readCodexUsage({ key: KEY, port: 20128, accountId: id,
      fetchImpl: async (url, options) => {
        fetched++;
        assert.equal(new URL(url).searchParams.get("accountId"), id);
        assert.equal(new URL(url).pathname, "/v1/usage");
        assert.equal(options.headers.Authorization, "Bearer " + KEY);
        return Response.json({ value: { fetchedAt: 1000, plan: "plus", limitReached: false,
          fiveHour: { usedPercent: 20, remainingPercent: 80, resetsAt: null }, weekly: null }, error: null });
      } });
    await read(a.id);
    await read(b.id);
    assert.equal(fetched, 2);
    assert.equal(manager.status().account_id, "account-a");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
