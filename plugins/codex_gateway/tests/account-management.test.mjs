import { test } from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../dist/backend/plugin.public.mjs";

const KEY = "account-management-test-key-0123456789abcdef";
const A = "a".repeat(64), B = "b".repeat(64);

test("live gateway owns explicit account selection, rename, removal; no quota or router involved", async () => {
  const accounts = [{ id: A, label: "A", selected: false, connected: true },
    { id: B, label: "B", selected: false, connected: true }];
  let active = null, upstreamCalls = 0;
  const status = () => ({ accounts: accounts.map(account => ({ ...account, selected: account.id === active })),
    activeAccountId: active, connected: !!active });
  const credentials = {
    load: async () => status(), status,
    selectAccount: async id => { assert.ok(accounts.some(a => a.id === id)); active = id; return status(); },
    renameAccount: async (id, label) => { accounts.find(a => a.id === id).label = label; return status(); },
    disconnectAccount: async () => { active = null; return status(); },
    removeAccount: async id => {
      const index = accounts.findIndex(a => a.id === id); assert.ok(index >= 0);
      accounts.splice(index, 1); if (active === id) active = null;
      return status();
    },
  };
  const gateway = createGateway({ apiKey: KEY, port: 0, websocketMode: "off",
    credentialManager: credentials, fetchImpl: async () => { upstreamCalls++; throw Error("Unexpected upstream call"); } });
  const { endpoint } = await gateway.start();
  const url = new URL(endpoint);
  const call = (action, body, key = KEY) => fetch(`${url.origin}/v1/accounts/${action}`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    assert.equal((await call("select", { id: A }, "invalid")).status, 401);
    assert.equal((await call("select", { id: "wrong" })).status, 400);
    const renamed = await call("rename", { id: A, label: "Work" });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).value.accounts[0].label, "Work");
    assert.equal(active, null, "renaming does not implicitly activate");
    const selected = await call("select", { id: A });
    assert.equal((await selected.json()).value.activeAccountId, A);
    assert.equal((await call("remove", { id: A })).status, 200);
    assert.equal(active, null, "deleting selected account never routes to B");
    assert.equal(accounts.length, 1);
    assert.equal((await (await call("select", { id: B })).json()).value.activeAccountId, B);
    const disconnected = await call("disconnect");
    assert.equal((await disconnected.json()).value.activeAccountId, null);
    assert.equal(accounts.length, 1, "Disconnect keeps encrypted account ready to reconnect");
    assert.equal((await (await call("select", { id: B })).json()).value.activeAccountId, B);
    assert.equal(upstreamCalls, 0, "account commands must not consume Codex 5-hour quota");
  } finally { await gateway.stop(); }
});
