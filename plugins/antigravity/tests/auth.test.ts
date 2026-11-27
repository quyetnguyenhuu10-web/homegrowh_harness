import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAuthManager } from "../src/auth.ts";
import type { AuthError } from "../src/auth.ts";

// Mock OAuth endpoints use fixture-only client configuration.
process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = "fixture-client";
process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = "fixture-secret";

const accountId = (email: string) => createHash("sha256").update(email.toLowerCase()).digest("hex");
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isAuthError = (value: unknown): value is AuthError =>
  typeof value === "object" && value !== null &&
  "source" in value && "type" in value && "operation" in value &&
  "data" in value && "causes" in value;

async function eventually(check: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await pause(10);
  }
  assert.fail("OAuth callback did not finish in time");
}

function mockGoogle() {
  const calls: Array<{ endpoint: string; options: RequestInit }> = [];
  let refreshes = 0;
  let loads = 0;
  let onboards = 0;
  let refreshFails = false;
  let loadFails = false;
  let projectId: string | null = "google-project-123";
  let onboardResponse: unknown = { done: true, response: {
    cloudaicompanionProject: { id: "onboard-project-456" }
  } };
  let email = "Engineer@Example.com";
  const mock: typeof fetch = async (url, options = {}) => {
    const endpoint = String(url);
    calls.push({ endpoint, options });
    const body = new URLSearchParams(typeof options.body === "string" ? options.body : "");
    if (endpoint === "https://oauth2.googleapis.com/token") {
      assert.equal(options.method, "POST");
      assert.equal(typeof body.get("client_secret"), "string");
      if (body.get("grant_type") === "authorization_code") {
        assert.ok((body.get("code_verifier")?.length ?? 0) >= 43);
        const redirectUri = body.get("redirect_uri");
        assert.ok(redirectUri);
        assert.equal(new URL(redirectUri).hostname, "127.0.0.1");
        return Response.json({
          access_token: "access-initial", refresh_token: "refresh-initial", expires_in: 3600
        });
      }
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "refresh-initial");
      refreshes++;
      if (refreshFails) return Response.json({
          error: "mock-server-secret-must-not-leak"
      }, { status: 401 });
      return Response.json({
        access_token: "access-renewed", refresh_token: "refresh-rotated", expires_in: 3600
      });
    }
    if (endpoint === "https://www.googleapis.com/oauth2/v1/userinfo") {
      assert.match(new Headers(options.headers).get("Authorization") ?? "", /^Bearer access-/);
      return Response.json({
        email, name: "Engineer", verified_email: true
      });
    }
    if (endpoint.endsWith("/v1internal:loadCodeAssist")) {
      loads++;
      assert.equal(options.method, "POST");
      assert.equal(new Headers(options.headers).get("User-Agent"), "antigravity/hub/2.24.0 darwin/arm64");
      assert.equal(new Headers(options.headers).get("X-Goog-Api-Client"), null);
      assert.deepEqual(JSON.parse(String(options.body)).metadata,
        { ideType: 9, platform: process.platform === "win32" ? 5 : 0, pluginType: 2 });
      if (loadFails) return Response.json({ error: "load denied" }, { status: 403 });
      return Response.json({
        cloudaicompanionProject: projectId,
        allowedTiers: [{ id: "other-tier", isDefault: false }, { id: "selected-tier", isDefault: true }]
      });
    }
    if (endpoint.endsWith("/v1internal:onboardUser")) {
      onboards++;
      assert.equal(options.method, "POST");
      assert.equal(new Headers(options.headers).get("User-Agent"), "antigravity/hub/2.24.0 darwin/arm64");
      assert.equal(new Headers(options.headers).get("X-Goog-Api-Client"), null);
      assert.deepEqual(JSON.parse(String(options.body)), {
        tierId: loadFails ? "legacy-tier" : "selected-tier",
        metadata: { ideType: 9, platform: process.platform === "win32" ? 5 : 0, pluginType: 2 }
      });
      return Response.json(onboardResponse);
    }
    throw new Error("Unexpected upstream endpoint");
  };
  return {
    mock, calls,
    setEmail(value: string) { email = value; },
    failRefresh(value: boolean) { refreshFails = value; },
    failLoad(value: boolean) { loadFails = value; },
    setProjectId(value: string | null) { projectId = value; },
    setOnboardResponse(value: unknown) { onboardResponse = value; },
    get loads() { return loads; },
    get onboards() { return onboards; },
    get refreshes() { return refreshes; }
  };
}

async function login(manager: ReturnType<typeof createAuthManager>) {
  const started = await manager.beginLogin();
  const authorize = new URL(started.authorize_url);
  assert.equal(authorize.hostname, "accounts.google.com");
  assert.equal(authorize.searchParams.get("response_type"), "code");
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorize.searchParams.get("access_type"), "offline");
  assert.equal(authorize.searchParams.get("redirect_uri"), started.redirect_uri);
  assert.ok(authorize.searchParams.get("scope")?.includes("experimentsandconfigs"));
  const state = authorize.searchParams.get("state");
  assert.ok(state && state.length > 32);
  assert.ok((authorize.searchParams.get("code_challenge")?.length ?? 0) > 32);
  const callback = new URL(started.redirect_uri);

  const rejected = new URL(callback);
  rejected.searchParams.set("state", "invalid-state");
  rejected.searchParams.set("code", "attacker");
  const badResponse = await fetch(rejected);
  assert.equal(badResponse.status, 400);
  assert.equal(manager.status().login_pending, true);

  callback.searchParams.set("state", state);
  callback.searchParams.set("code", "valid-code");
  const response = await fetch(callback);
  assert.equal(response.status, 200);
  await eventually(() => !manager.status().login_pending);
  assert.equal(manager.status().lastLoginError, null);
  return started;
}

test("PKCE callback stores encrypted OAuth multi-account vault without auto-selecting", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const google = mockGoogle();
  const manager = createAuthManager({ dataDir: directory, fetchImpl: google.mock });
  t.after(() => manager.close());
  await manager.load();
  await login(manager);

  const id = accountId("engineer@example.com");
  const initial = manager.status();
  assert.equal(initial.activeAccountId, null, "OAuth login alone never activates an account");
  assert.equal(initial.connected, false);
  assert.equal(initial.accounts.length, 1);
  assert.equal(initial.accounts[0].id, id);
  assert.equal(initial.accounts[0].projectId, "google-project-123");
  await eventually(() => google.onboards >= 1);
  const oauthProjectCalls = google.calls.filter(call =>
    call.endpoint.endsWith("/v1internal:loadCodeAssist") ||
    call.endpoint.endsWith("/v1internal:onboardUser"));
  assert.equal(oauthProjectCalls.length, 2);
  assert.ok(oauthProjectCalls.every(call =>
    new Headers(call.options.headers).get("x-request-source") === "local"));
  assert.deepEqual(Object.keys(initial.accounts[0]).sort(),
    ["accountId", "email", "expiresAt", "hasCredentials", "id", "label", "projectId", "projectReady", "selected"].sort());
  assert.equal(JSON.stringify(initial).includes("access-initial"), false);

  const files = await readdir(directory);
  assert.ok(files.includes("vault.key.dpapi"));
  assert.ok(files.includes("accounts.enc.json"));
  const credential = await readFile(join(directory, "accounts.enc.json"), "utf8");
  assert.equal(credential.includes("access-initial"), false);
  assert.equal(credential.includes("refresh-initial"), false);
  assert.equal(credential.includes("engineer@example.com"), false);
  assert.equal(credential.includes(id), false);
  assert.equal((await readFile(join(directory, "vault.key.dpapi"), "utf8")).length > 30, true);

  await manager.select(id);
  assert.equal(manager.status().connected, true);
  assert.deepEqual(await manager.access(), {
    token: "access-initial", projectId: "google-project-123", accountId: id,
    expiresAt: initial.accounts[0].expiresAt
  });
  assert.equal(manager.current()?.id, id);
  google.setEmail("second@example.com");
  await login(manager);
  const secondId = accountId("second@example.com");
  assert.equal(manager.status().accounts.length, 2);
  assert.equal(manager.status().activeAccountId, id, "adding another account must never switch the selection");
  assert.equal((await manager.access()).accountId, id);
  await manager.select(secondId);
  assert.equal((await manager.access()).accountId, secondId);
  await manager.select(id);
  await manager.close();

  const restored = createAuthManager({ dataDir: directory, fetchImpl: google.mock });
  t.after(() => restored.close());
  assert.equal((await restored.load()).activeAccountId, id);
  assert.equal((await restored.access()).token, "access-initial");
  assert.equal(restored.status().accounts.length, 2);
  await restored.disconnect();
  assert.equal(restored.status().activeAccountId, null);
  assert.equal(restored.status().accounts.length, 2);
  await restored.select(id);
  await restored.remove(id);
  assert.equal(restored.status().accounts.length, 1);
  assert.equal(restored.status().activeAccountId, null);
  await restored.remove(secondId);
  assert.equal(restored.status().accounts.length, 0);
  await assert.rejects(restored.access(), (e: unknown) =>
    isAuthError(e) && e.source === "antigravity" && e.type === "validation_error" &&
    Array.isArray(e.data) && Array.isArray(e.causes));
});

test("9Router lazy Code Assist onboarding resolves missing project and persists it", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-onboard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const google = mockGoogle();
  google.setProjectId(null);
  const manager = createAuthManager({ dataDir: directory, fetchImpl: google.mock,
    sleepImpl: async () => {} });
  t.after(() => manager.close());
  await login(manager);
  const id = accountId("engineer@example.com");
  assert.equal(manager.status().accounts[0].projectReady, false);
  assert.equal(google.loads, 1);
  assert.equal(google.onboards, 0, "OAuth postExchange skips onboarding if no project was loaded");
  await manager.select(id);
  const [first, second] = await Promise.all([manager.access(), manager.access()]);
  assert.equal(first.projectId, "onboard-project-456");
  assert.equal(second.projectId, "onboard-project-456");
  assert.equal(manager.status().accounts[0].projectId, "onboard-project-456");
  assert.equal(google.loads, 2, "One lazy loadCodeAssist for both concurrent accesses");
  assert.equal(google.onboards, 1);
  const projectCalls = google.calls.filter(call =>
    call.endpoint.endsWith("/v1internal:loadCodeAssist") ||
    call.endpoint.endsWith("/v1internal:onboardUser"));
  assert.equal(new Headers(projectCalls[0].options.headers).get("x-request-source"), "local");
  assert.equal(new Headers(projectCalls[1].options.headers).get("x-request-source"), null);
  assert.equal(new Headers(projectCalls[2].options.headers).get("x-request-source"), null);
  await manager.close();
  const restored = createAuthManager({ dataDir: directory, fetchImpl: google.mock });
  t.after(() => restored.close());
  assert.equal((await restored.access()).projectId, "onboard-project-456");
  assert.equal(google.loads, 2, "Persisted real project ID prevents re-onboarding");
});

test("9Router lazy onboarding returns null after two unfinished polls; executor may use a random project", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-fallback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const google = mockGoogle();
  google.setProjectId(null);
  google.setOnboardResponse({ done: false });
  const delays: number[] = [];
  const manager = createAuthManager({ dataDir: directory, fetchImpl: google.mock,
    sleepImpl: async ms => { delays.push(ms); } });
  t.after(() => manager.close());
  await login(manager);
  await manager.select(accountId("engineer@example.com"));
  const access = await manager.access();
  assert.equal(access.projectId, null);
  assert.equal(manager.status().accounts[0].projectReady, false);
  assert.equal(google.onboards, 2);
  assert.equal(delays.length, 2);
  assert.ok(delays.every(ms => ms >= 12_000 && ms < 17_000));
});

test("9Router OAuth stores a valid account even when loadCodeAssist fails", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-load-error-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const google = mockGoogle();
  google.failLoad(true);
  const manager = createAuthManager({ dataDir: directory, fetchImpl: google.mock });
  t.after(() => manager.close());
  await login(manager);
  assert.equal(manager.status().accounts[0].projectId, null);
  assert.equal(google.loads, 1);
  await manager.select(accountId("engineer@example.com"));
  assert.equal((await manager.access()).projectId, null);
  assert.equal(google.loads, 2);
});

test("refresh is serialized per account and stores rotated tokens without switching", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-refresh-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const google = mockGoogle();
  let now = 1_700_000_000_000;
  const manager = createAuthManager({ dataDir: directory, fetchImpl: google.mock, clock: () => now });
  t.after(() => manager.close());
  await login(manager);
  const id = accountId("engineer@example.com");
  await manager.select(id);
  now += 3_350_000;

  const [one, two] = await Promise.all([manager.access(id), manager.access(id)]);
  assert.equal(one.token, "access-renewed");
  assert.equal(two.token, "access-renewed");
  assert.equal(google.refreshes, 1);
  assert.equal(manager.status().activeAccountId, id);
  await manager.close();

  const second = createAuthManager({ dataDir: directory, fetchImpl: google.mock, clock: () => now });
  t.after(() => second.close());
  assert.equal((await second.access()).token, "access-renewed");
  assert.equal(google.refreshes, 1);
});

test("OAuth callback errors are redacted; close frees loopback listener", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-close-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = createAuthManager({ dataDir: directory, fetchImpl: async () => {
    throw new Error("OAuth callback must never reach upstream");
  } });
  await manager.load();
  const started = await manager.beginLogin();
  const state = new URL(started.authorize_url).searchParams.get("state");
  assert.ok(state);
  const callback = new URL(started.redirect_uri);
  callback.searchParams.set("state", state);
  callback.searchParams.set("error", "access_denied");
  assert.equal((await fetch(callback)).status, 400);
  await eventually(() => !manager.status().login_pending);
  const error = manager.status().lastLoginError;
  assert.ok(error);
  assert.deepEqual(Object.keys(error).sort(),
    ["source", "operation", "type", "message", "data", "causes"].sort());
  assert.equal(error.type, "authorization_error");
  assert.equal(JSON.stringify(error).includes("access_denied"), false);
  await manager.close();
  await assert.rejects(manager.beginLogin(), (e: unknown) =>
    isAuthError(e) && e.type === "validation_error");
});

test("concurrent beginLogin calls reserve exactly one loopback callback", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-concurrent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = createAuthManager({ dataDir: directory });
  t.after(() => manager.close());
  const results = await Promise.allSettled([manager.beginLogin(), manager.beginLogin()]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(results.filter((entry) => entry.status === "rejected" &&
    isAuthError(entry.reason) && entry.reason.type === "validation_error").length, 1);
  assert.equal(manager.status().login_pending, true);
  await manager.close();
  assert.equal(manager.status().login_pending, false);
});

test("refresh HTTP error is a six-field HHError, with no retries or account switching", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-error-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const google = mockGoogle();
  let now = 1_700_000_000_000;
  const manager = createAuthManager({ dataDir: directory, fetchImpl: google.mock, clock: () => now });
  t.after(() => manager.close());
  await login(manager);
  const id = accountId("engineer@example.com");
  await manager.select(id);
  now += 3_400_000;
  google.failRefresh(true);
  await assert.rejects(manager.access(), (error: unknown) => {
    assert.ok(isAuthError(error));
    assert.equal(error.type, "http_error");
    assert.deepEqual(Object.keys(error).sort(),
      ["source", "operation", "type", "message", "data", "causes"].sort());
    const metadata = error.data[0] as { status_code?: number; body_redacted?: boolean };
    assert.equal(metadata.status_code, 401);
    assert.equal(metadata.body_redacted, true);
    assert.equal(JSON.stringify(error).includes("mock-server-secret"), false);
    return true;
  });
  assert.equal(google.refreshes, 1);
  assert.equal(manager.status().activeAccountId, id);
  google.failRefresh(false);
  now -= 3_400_000;
  assert.equal((await manager.access()).token, "access-initial",
    "failed refresh leaves original credential intact");
});

test("encrypted vault corruption fails closed, retaining original data", {
  skip: process.platform !== "win32" && "Windows CurrentUser DPAPI required"
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hh-antigravity-corrupt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = createAuthManager({ dataDir: directory, fetchImpl: mockGoogle().mock });
  await login(manager);
  await manager.close();
  const file = join(directory, "accounts.enc.json");
  const original = JSON.parse(await readFile(file, "utf8"));
  original.tag = Buffer.alloc(16).toString("base64");
  const corrupted = JSON.stringify(original);
  await writeFile(file, corrupted, "utf8");
  const loaded = createAuthManager({ dataDir: directory });
  t.after(() => loaded.close());
  await assert.rejects(loaded.load(), (e: unknown) =>
    isAuthError(e) && e.operation === "read_vault" && e.type === "protocol_error" &&
    Array.isArray(e.data) && Array.isArray(e.causes));
  assert.equal(await readFile(file, "utf8"), corrupted, "unreadable vault must not be reset");
});
