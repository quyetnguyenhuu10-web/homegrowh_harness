import { test } from "node:test";
import assert from "node:assert/strict";
import { is_hh_error } from "../../../package/error_contract/error.mjs";
import { createCodexPlugin } from "../dist/backend/plugin.public.mjs";

test("plugin Result and get_error preserve a dependency error instead of rebuilding it", async () => {
  const plugin = createCodexPlugin({ runAction: async () => null });
  await plugin.invoke({ api: 5, input: {} });
  let bad;
  await assert.rejects(plugin.invoke({ api: 15, input: { instanceId: "bad-origin", rendererOrigin: "https://invalid" } }),
    cause => {
      bad = cause.cause;
      assert.match(cause.message, /Invalid renderer origin/);
      return is_hh_error(bad) && bad.type === "validation_error";
    });
  const errors = await plugin.invoke({ api: 5, input: {} });
  assert.strictEqual(errors[0], bad);
  assert.deepEqual(await plugin.invoke({ api: 5, input: {} }), []);
});


const root = { source: "filesystem", operation: "read", type: "system_error", message: "Denied",
  data: [{ code: 5, path: "vault.json" }], causes: [] };
test("async action failure is awaited, forwarded by identity and visible via get_error", async () => {
  const owner = createCodexPlugin({ runAction: async () => { throw root; } });
  await assert.rejects(owner.invoke({ api: 18, input: {} }), error => {
    assert.equal(error.message, "Denied");
    assert.strictEqual(error.cause, root);
    return true;
  });
  assert.strictEqual((await owner.invoke({ api: 5, input: {} }))[0], root);
});

test("backend returns OAuth URL without attempting to spawn a browser", async () => {
  let panel;
  const auth = "https://auth.openai.com/oauth/authorize?state=unique-state&code_challenge=challenge-abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
  const owner = createCodexPlugin({
    runAction: async operation => operation === "local-key" ? "z".repeat(40) : {},
    probe: async () => ({ running: false, verified: false, errors: [] }),
    createGatewayImpl: () => ({
      start: async () => ({ connected: false }),
      beginLogin: async () => ({ authorize_url: auth }),
      stop: async () => {},
      status: () => ({ running: true, accounts: [] }),
    }),
    openPanel: async (_id, _origin, callbacks) => { panel = callbacks; return { ready: true, url: "http://127.0.0.1/" }; },
  });
  await owner.invoke({ api: 15, input: { instanceId: "unit-failed-browser", rendererOrigin: "http://127.0.0.1:12345" } });
  try {
    const result = await panel.setupAction("add_account");
    assert.equal(result.authorize_url, auth);
    assert.equal(result.opened, undefined);
    assert.equal(result.launch, undefined,
      "only the registered Electron Host owns browser launch acknowledgment");
  } finally { await owner.invoke({ api: 4, input: {} }); }
});

test("backend owns Add/Connect workflow and never takes over an external gateway", async () => {
  let callbacks, external = true;
  const calls = [];
  const owner = createCodexPlugin({
    runAction: async action => { calls.push(action); return action === "local-key" ? "a".repeat(40) : {}; },
    probe: async () => ({ running: external, verified: true, errors: [] }),
    fetchImpl: async (url, options) => {
      const action = url.split("/").at(-1);
      calls.push("external:" + action);
      if (action === "login") return Response.json({ value: {
        authorize_url: "https://auth.openai.com/oauth/authorize?state=a&code_challenge=b&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
      }, error: null });
      if (action === "select") return Response.json({ value: { activeAccountId: JSON.parse(options.body).id }, error: null });
      throw Error("Unexpected account command: " + action);
    },
    openPanel: async (_id, _origin, handlers) => { callbacks = handlers; return { ready: true, url: "http://127.0.0.1/" }; },
    createGatewayImpl: () => ({
      start: async () => { calls.push("start"); return { connected: true }; },
      beginLogin: async () => { calls.push("login"); return { authorize_url:
        "https://auth.openai.com/oauth/authorize?state=a&code_challenge=b&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback" }; },
      selectAccount: async id => { calls.push("select:" + id); return { activeAccountId: id }; },
      stop: async () => {}, status: () => ({ running: true, accounts: [] }),
    }),
  });
  await owner.invoke({ api: 15, input: { instanceId: "unit", rendererOrigin: "http://127.0.0.1:12345" } });
  assert.deepEqual(calls, [], "opening panel never starts/login/tests");
  await callbacks.setupAction("add_account");
  assert.deepEqual(calls, ["ensure-key", "local-key", "local-key", "external:login"],
    "External gateway accepts login without starting a second gateway");
  calls.length = 0;
  await callbacks.selectAccount("a".repeat(64));
  assert.deepEqual(calls, ["ensure-key", "local-key", "local-key", "external:select"],
    "External gateway accepts manual Connect without a second OAuth login");
  external = false; calls.length = 0;
  await callbacks.setupAction("add_account");
  assert.deepEqual(calls, ["ensure-key", "local-key", "start", "login"]);
  calls.length = 0;
  await callbacks.selectAccount("a".repeat(64));
  assert.deepEqual(calls, ["ensure-key", "select:" + "a".repeat(64)], "Connect never logs in or auto-switches");
  await owner.invoke({ api: 4, input: {} });
});
