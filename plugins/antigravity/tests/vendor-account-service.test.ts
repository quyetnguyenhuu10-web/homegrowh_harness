import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"

const generated = fileURLToPath(new URL("../dist/index.js", import.meta.url))
const { createAccountService, createAntigravityApplication, createGateway } = await import(pathToFileURL(generated).href)
const KEY = "native-antigravity-test-key-12345678901234567890"
const GRANT = "vendor-antigravity-control-grant-fixture"
const A = "a".repeat(64), B = "b".repeat(64)
const nativePath = "/v1/antigravity/native-auth"
const authorizationPath = "/v1/antigravity/authorization"
const verifier = { key_sha256: createHash("sha256").update(KEY, "utf8").digest("hex") }

function fixture(initial: string | null = A, shortExpiry = false) {
  let selected = initial, registered = false, rejected = false, refreshes = 0
  let expiresAt = Date.now() + (shortExpiry ? 200 : 3600000)
  const accounts = new Set([A, B])
  let loginSaved: ((id: string) => void) | undefined
  let resolveRefresh: (() => void) | undefined
  const refreshed = new Promise<void>(resolve => { resolveRefresh = resolve })
  const calls: { path: string; method: string; body: any }[] = []
  const status = () => ({
    selectedAccountId: selected, hasCredentials: selected !== null,
    accounts: [...accounts].map(id => ({ id, selected: id === selected, hasCredentials: true, expiresAt })),
  })
  const auth = {
    status, load: async () => status(), close: async () => {},
    onLoginSaved: (listener: (id: string) => void) => { loginSaved = listener; return () => { loginSaved = undefined } },
    select: async (id: string) => { selected = id; return status() },
    disconnect: async () => { selected = null; return status() },
    remove: async (id: string) => { accounts.delete(id); if (selected === id) selected = null; return status() },
    access: async (id: string) => {
      if (shortExpiry && refreshes++ > 0) expiresAt = Date.now() + 3600000
      return { token: "fixture-token-" + id[0] + (shortExpiry && refreshes > 1 ? "-renewed" : ""),
        accountId: id, projectId: id === A ? "fixture-project" : null, expiresAt }
    },
  }
  const fetchImpl: typeof fetch = async (input, options = {}) => {
    const url = new URL(String(input))
    assert.equal(url.origin, "https://vendor.example.test")
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer " + GRANT)
    assert.equal(options.redirect, "error")
    assert.ok(!JSON.stringify(options).includes(KEY))
    const body = options.body ? JSON.parse(String(options.body)) : null
    calls.push({ path: url.pathname, method: String(options.method), body })
    if (rejected) return Response.json({}, { status: 503 })
    if (url.pathname === nativePath) {
      assert.deepEqual(body, verifier); registered = true
    } else {
      assert.equal(url.pathname, authorizationPath)
      assert.ok(registered, "authorization must follow native verifier")
      if (body?.access_token?.endsWith("-renewed")) resolveRefresh?.()
    }
    return Response.json({ value: { accepted: true }, error: null })
  }
  const service = createAccountService({ apiKey: KEY, auth, fetchImpl,
    vendorUrl: "https://vendor.example.test", vendorControlGrant: GRANT })
  return { service, auth, fetchImpl, calls, refreshed,
    expiry: () => expiresAt, restartVendor: () => { registered = false },
    reject: () => { rejected = true }, accept: () => { rejected = false },
    loginSaved: (id: string) => loginSaved?.(id) }
}

test("selected account restores with hashed native verifier; reselect recovers Vendor restart; clearing retains vault", async () => {
  const f = fixture()
  await f.service.start()
  try {
    assert.deepEqual(f.calls, [
      { path: nativePath, method: "PUT", body: verifier },
      { path: authorizationPath, method: "PUT", body: { access_token: "fixture-token-a", account_id: A,
        expires_at_ms: f.expiry(), project_id: "fixture-project" } },
    ])
    f.restartVendor()
    await f.service.selectAccount(A)
    assert.deepEqual(f.calls.slice(2).map(call => [call.path, call.method]),
      [[nativePath, "PUT"], [authorizationPath, "DELETE"], [authorizationPath, "PUT"]])
    await f.service.selectAccount(B)
    assert.equal((f.calls.at(-1)?.body as { project_id?: string | null })?.project_id, null)
    await f.service.disconnectAccount()
    assert.equal(f.service.status().selectedAccountId, null)
    assert.equal(f.service.status().accounts.length, 2)
    assert.equal(f.calls.at(-1)?.method, "DELETE")
    assert.equal(f.service.status().authorizationSynced, true)
  } finally { await f.service.stop() }
})

test("rejected verifier blocks startup publication and explicit selection recovers", async () => {
  const f = fixture(null)
  f.reject()
  await f.service.start()
  try {
    assert.deepEqual(f.calls.map(call => call.path), [nativePath])
    assert.equal(f.service.status().authorizationSynced, false)
    f.accept()
    await f.service.selectAccount(A)
    assert.equal(f.service.status().selectedAccountId, A)
    assert.equal(f.service.status().authorizationSynced, true)
    f.reject()
    await assert.rejects(f.service.selectAccount(B))
    assert.equal(f.service.status().selectedAccountId, A)
  } finally { await f.service.stop() }
})

test("one-shot expiry refresh publishes a renewed grant", async () => {
  const f = fixture(A, true)
  await f.service.start()
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([f.refreshed, new Promise<void>((_, reject) => {
      timeout = setTimeout(() => reject(Error("expiry callback did not run")), 3000)
    })])
    assert.equal(f.calls.at(-1)?.body.access_token, "fixture-token-a-renewed")
    assert.ok(f.calls.at(-1)?.body.expires_at_ms > Date.now())
  } finally { clearTimeout(timeout); await f.service.stop() }
})

test("model registration activates the account service with configured remote endpoint", async () => {
  const f = fixture()
  const prevUrl = process.env.HH_VENDOR_URL, prevGrant = process.env.HH_VENDOR_CONTROL_GRANT
  process.env.HH_VENDOR_URL = "https://vendor.example.test"
  process.env.HH_VENDOR_CONTROL_GRANT = GRANT
  const owner = createAntigravityApplication({ readKey: () => KEY,
    ensureCredential: async () => ({ created: false, credential_id: "antigravity/local" }),
    authFactory: () => f.auth, fetchImpl: f.fetchImpl })
  try {
    const result = await owner.request("extension_models", {})
    assert.equal(result.error, null)
    assert.ok(result.value.every((model: { active_endpoint: string }) =>
      model.active_endpoint === "https://vendor.example.test/v1/antigravity/responses"))
    assert.deepEqual(f.calls.map(call => call.path), [nativePath, authorizationPath])
  } finally {
    await owner.request("stop", {})
    if (prevUrl === undefined) delete process.env.HH_VENDOR_URL; else process.env.HH_VENDOR_URL = prevUrl
    if (prevGrant === undefined) delete process.env.HH_VENDOR_CONTROL_GRANT; else process.env.HH_VENDOR_CONTROL_GRANT = prevGrant
  }
})

test("legacy TypeScript production listener is disabled", () => {
  assert.throws(() => createGateway({ apiKey: KEY, port: 20129 }),
    (error: any) => /mock-fixture only/.test(error.message))
})
