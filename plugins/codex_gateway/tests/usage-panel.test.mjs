import { test } from "node:test";
import assert from "node:assert/strict";
import { openCodexSetupPanel, closeCodexSetupPanel } from "../dist/backend/plugin.public.mjs";

const a = "a".repeat(64), b = "b".repeat(64);
test("Codex panel local routes are owned by plugin, scoped to panel origin and exact account IDs", async t => {
  const rendererOrigin = "http://127.0.0.1:54321";
  let selectedAccountId = a, sideEffects = 0;
  const opened = await openCodexSetupPanel("control-api-test", rendererOrigin, {
    getAccounts: async () => ({ accounts: [{ id: a, label: "One" }, { id: b, label: "Two" }],
      selectedAccountId, running: true, verified: true, ownedByPanel: true }),
    selectAccount: async id => { selectedAccountId = id; sideEffects++; return { selectedAccountId }; },
    setupAction: async method => { sideEffects++; return { method }; },
  });
  const url = path => new URL(path, opened.url).href;
  const request = (path, options = {}) => fetch(url(path), { ...options,
    headers: { Origin: rendererOrigin, ...options.headers } });
  try {
    const forbidden = await fetch(url("accounts")).catch(cause => {
      if (cause?.cause?.code === "EACCES") {
        t.skip("Workspace sandbox blocks loopback TCP connections");
        return null;
      }
      throw cause;
    });
    if (!forbidden) return;
    assert.equal(forbidden.status, 403, "no Origin header must never read account metadata");
    const incorrectOrigin = await request("accounts", {
      headers: { Origin: "http://127.0.0.1:54322" },
    });
    assert.equal(incorrectOrigin.status, 403);
    const list = await request("accounts");
    assert.equal(list.status, 200);
    const before = (await list.json()).value;
    assert.equal(before.accounts.length, 2);
    assert.equal(before.selectedAccountId, a);
    assert.equal(sideEffects, 0, "status only reads");
    const malformed = await request("select", {
      method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: "bad",
    });
    assert.equal(malformed.status, 409);
    assert.equal(sideEffects, 0);
    const select = await request("select", {
      method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: b,
    });
    assert.equal(select.status, 200);
    assert.equal((await select.json()).value.selectedAccountId, b);
    const setup = await request("action", { method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ method: "start" }),
    });
    assert.equal(setup.status, 200);
    assert.equal((await setup.json()).value.method, "start");
    assert.equal(sideEffects, 2, "only explicit POSTs mutate owner state");
    const invalid = await request("action", { method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ method: "remove_everything" }),
    });
    assert.equal(invalid.status, 409); assert.equal(sideEffects, 2);
  } finally {
    assert.deepEqual(await closeCodexSetupPanel("control-api-test"), { closed: true });
  }
  assert.deepEqual(await closeCodexSetupPanel("control-api-test"), { closed: true });
});
