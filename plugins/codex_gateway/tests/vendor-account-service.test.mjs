import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createAccountService, createGateway } from "../dist/backend/plugin.public.mjs";

const A = "a".repeat(64), B = "b".repeat(64);
const KEY = "native-local-key-fixture-0123456789abcdef";
const GRANT = "vendor-control-grant-fixture-0123456789abcdef";
test("legacy inference factory refuses production listener before touching storage", () => {
  assert.throws(() => createGateway({ apiKey: KEY, port: 20128 }),
    /Legacy TypeScript inference is test-fixture only/);
});
function fixture(selected = A, rejectInitially = false) {
  const expires = Date.now() + 3600000;
  const ids = new Set([A, B]);
  const status = () => ({
    activeAccountId: selected, selectedAccountId: selected, expires_at: selected ? expires : null,
    hasCredentials: !!selected, accounts: [...ids].map(id => ({
      id, selected: id === selected, hasCredentials: true,
    })),
  });
  const credentials = {
    status, load: async () => status(),
    access: async id => ({ token: "fixture-token-" + id[0], accountId: "fixture-provider-" + id[0] }),
    selectAccount: async id => { selected = id; return status(); },
    disconnectAccount: async () => { selected = null; return status(); },
    removeAccount: async id => { ids.delete(id); if (selected === id) selected = null; return status(); },
  };
  const calls = [];
  let rejected = rejectInitially;
  const service = createAccountService({
    apiKey: KEY, credentialManager: credentials, vendorUrl: "https://vendor.example.test",
    vendorControlGrant: GRANT, fetchImpl: async (url, request) => {
      const path = new URL(url).pathname;
      assert.equal(url, "https://vendor.example.test" + path);
      assert.ok(["/v1/native-auth", "/v1/authorization"].includes(path));
      assert.equal(request.headers.Authorization, "Bearer " + GRANT);
      assert.equal(request.redirect, "error");
      assert.ok(!JSON.stringify(request).includes(KEY), "raw Native/vault key must not leave the extension");
      calls.push([path, request.method, request.body ? JSON.parse(request.body) : null]);
      return new Response(JSON.stringify({ value: { accepted: true }, error: null }),
        { status: rejected ? 503 : 200 });
    },
  });
  return { service, calls, expires, reject: () => { rejected = true; }, accept: () => { rejected = false; } };
}

const verifier = ["/v1/native-auth", "PUT", { key_sha256: createHash("sha256").update(KEY, "utf8").digest("hex") }];
const authorization = (method, body) => ["/v1/authorization", method, body];

test("account service pushes selected credentials on startup, switch, clear, and removal", async () => {
  const { service, calls, expires } = fixture();
  await service.start();
  try {
    assert.deepEqual(calls, [verifier, authorization("PUT", {
      access_token: "fixture-token-a", account_id: "fixture-provider-a", expires_at_ms: expires,
    })]);
    assert.equal(service.status().authorizationSynced, true);
    await service.selectAccount(B);
    assert.deepEqual(calls.slice(2), [authorization("DELETE", null), authorization("PUT", {
      access_token: "fixture-token-b", account_id: "fixture-provider-b", expires_at_ms: expires,
    })]);
    await service.disconnectAccount();
    assert.equal(service.status().selectedAccountId, null);
    assert.equal(service.status().accounts.length, 2);
    await service.selectAccount(A);
    await service.removeAccount(A);
    assert.deepEqual(calls.at(-1), authorization("DELETE", null));
    assert.equal(service.status().selectedAccountId, null);
  } finally { await service.stop(); }
});

test("verifier registration precedes empty selection and failure prevents authorization publication", async () => {
  const { service, calls, accept } = fixture(null, true);
  await service.start();
  try {
    assert.deepEqual(calls, [verifier]);
    assert.equal(service.status().authorizationSynced, false);
    accept();
    await service.selectAccount(A);
    assert.deepEqual(calls.slice(0, 3), [verifier, verifier, authorization("DELETE", null)]);
    assert.equal(service.status().authorizationSynced, true);
    await service.stop();
    calls.length = 0;
    await service.start();
    assert.deepEqual(calls[0], verifier, "new service lifecycle registers the verifier again");
  } finally { await service.stop(); }
});

test("failed vendor revocation does not silently switch the local selection", async () => {
  const { service, reject } = fixture();
  await service.start();
  try {
    reject();
    await assert.rejects(service.selectAccount(B));
    assert.equal(service.status().selectedAccountId, A);
    assert.equal(service.status().authorizationSynced, false);
    assert.ok(service.status().errors.length);
  } finally { await service.stop(); }
});
