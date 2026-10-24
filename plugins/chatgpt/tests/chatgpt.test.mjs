import test from "node:test";
import assert from "node:assert/strict";
import { createOAuth } from "../src/oauth.mjs";
import { createGateway, createTerminalTracker } from "../src/gateway.mjs";
import { toChatGptRequest } from "../src/request.mjs";
import { AUTH } from "../src/config.mjs";

function memoryStore() {
  let stored = null;
  return { async load() { return stored === null ? null : structuredClone(stored); },
    async save(value) { stored = structuredClone(value); },
    inspect() { return stored; } };
}
function idToken(claims) {
  return [Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"), "test"].join(".");
}

test("PKCE dynamic app registration, state/nonce, persistence and single-flight refresh", async () => {
  const store = memoryStore();
  let nonce, tokenCalls = 0, refreshCalls = 0;
  const auth = createOAuth({ store, callbackPort: 0, fetchImpl: async (_url, request) => {
    const form = new URLSearchParams(request.body);
    tokenCalls++;
    assert.equal(form.get("client_id"), "oaiapp_test123");
    assert.equal(form.get("resource"), AUTH.resource);
    if (form.get("grant_type") === "authorization_code") {
      assert.ok(form.get("code_verifier")?.length > 32);
      return Response.json({
        access_token: "first", refresh_token: "refresh1", expires_in: 1,
        scope: AUTH.scope,
        id_token: idToken({ iss: "https://auth.openai.com", aud: "oaiapp_test123", sub: "alice",
          nonce, exp: Math.floor(Date.now() / 1000) + 3600 }),
      });
    }
    refreshCalls++;
    assert.equal(form.get("refresh_token"), "refresh1");
    return Response.json({ access_token: "second", refresh_token: "refresh2", expires_in: 3600, scope: AUTH.scope });
  } });
  const login = await auth.beginLogin();
  const url = new URL(login.authorize_url);
  assert.equal(url.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(url.searchParams.get("agent_name_hint"), "Homegrowth Harness");
  assert.equal(url.searchParams.get("scope"), AUTH.scope);
  assert.ok(url.searchParams.get("code_challenge"));
  nonce = url.searchParams.get("nonce");
  const bad = await fetch(login.callback + "?state=bad&code=bad&client_id=oaiapp_test123");
  assert.equal(bad.status, 400);
  assert.equal(auth.status().login_pending, true);
  await auth.submitCallback(login.callback + "?state=" + encodeURIComponent(url.searchParams.get("state")) + "&code=good&client_id=oaiapp_test123");
  assert.equal(auth.status().connected, true);
  assert.equal(store.inspect().registration.clientId, "oaiapp_test123");
  assert.equal(store.inspect().credential.subject, "alice");
  assert.deepEqual(await Promise.all([auth.access(), auth.access(), auth.access()]), ["second", "second", "second"]);
  assert.equal(refreshCalls, 1);
  assert.equal(tokenCalls, 2);
  assert.equal(store.inspect().credential.refreshToken, "refresh2");
});

test("Responses request preserves ordered stateless tool/reasoning history", () => {
  const reasoning = { type: "reasoning", id: "rs_original", encrypted_content: "opaque", summary: [] };
  const result = toChatGptRequest({
    model: "gpt-6.1-sol", stream: false, store: true, max_output_tokens: 1234,
    reasoning: { effort: "high" },
    input: [
      { type: "message", role: "system", content: [{ type: "input_text", text: "Rules" }] },
      reasoning,
      { type: "function_call", call_id: "c1", name: "Shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ],
    tools: [{ type: "function", function: { name: "Shell", description: "shell", parameters: { type: "object", properties: {} } } }],
  });
  assert.equal(result.input[0].role, "developer");
  assert.deepEqual(result.input[1], reasoning);
  assert.equal(result.input[2].call_id, "c1");
  assert.equal(result.input[3].output, "ok");
  assert.equal(result.tools[0].name, "Shell");
  assert.equal(result.store, false);
  assert.equal(result.stream, true);
  assert.equal("max_output_tokens" in result, false);
  assert.ok(result.include.includes("reasoning.encrypted_content"));
  assert.throws(() => toChatGptRequest({ model: "x", input: [{}], tools: [{ type: "mcp" }] }), /Hosted tool/);
});

test("SSE tracker handles split UTF-8, CRLF and only completed as success", () => {
  const tracker = createTerminalTracker();
  const message = Buffer.from('event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"🍀"}\r\n\r\nevent: response.completed\r\ndata: {"type":"response.completed"}\r\n\r\n');
  for (const byte of message) tracker.feed(Buffer.from([byte]));
  assert.equal(tracker.terminal, "response.completed");
  const failed = createTerminalTracker();
  failed.feed(Buffer.from('data: {"type":"response.failed"}\n\n'));
  assert.equal(failed.terminal, "response.failed");
});

test("local gateway authenticates and transparently streams tool events, closes on stop", async () => {
  let seen;
  const auth = { async init() {}, status: () => ({ connected: true }), access: async () => "upstream-access",
    cancelLogin() {} };
  const key = "k".repeat(40);
  const gateway = createGateway({ auth, apiKey: key, port: 0, fetchImpl: async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer upstream-access");
    if (url.endsWith("/models")) return Response.json({ models: [{ slug: "gpt-6.1-sol" }] });
    seen = JSON.parse(options.body);
    return new Response('event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","name":"Shell","call_id":"c1","arguments":"{}"}}\n\nevent: response.completed\ndata: {"type":"response.completed"}\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  const started = await gateway.start();
  const endpoint = started.endpoint;
  try {
    const unauthorized = await fetch(endpoint, { method: "POST", body: "{}" });
    assert.equal(unauthorized.status, 401);
    const models = await fetch(started.models_endpoint, { headers: { Authorization: "Bearer " + key } });
    assert.equal((await models.json()).models[0].slug, "gpt-6.1-sol");
    const response = await fetch(endpoint, { method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: "hi" }] }) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /response\.completed/);
    assert.equal(seen.store, false);
    assert.equal(seen.stream, true);
  } finally { await gateway.stop(); }
  assert.equal(gateway.status().running, false);
});
