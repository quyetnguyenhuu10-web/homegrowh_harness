import test from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../src/gateway.mjs";
import { isResponsesLiteModel, toCodexRequest, upstreamModelId } from "../src/request.mjs";

const KEY = "test-key-0123456789abcdef0123456789abcdef";

test("Codex input is Responses, store=false, stream=true, and strips unsupported fields", () => {
  const body = toCodexRequest({
    model: "codex/gpt-5.6-sol", stream: false, store: true,
    input: [
      { role: "system", content: "Instructions", id: "msg_server" },
      { role: "user", content: [{ type: "input_text", text: "Hi" }] },
      { type: "item_reference", id: "rs_invalid" },
    ],
    tools: [{ type: "function", function: {
      name: "read", description: "Read files",
      parameters: { type: "object", properties: { path: { type: "string", pattern: "\\p{Letter}+" } } },
    } }],
    reasoning: { effort: "medium" },
    max_output_tokens: 800, temperature: 1.5, previous_response_id: "resp_old",
  });
  assert.equal(body.model, "gpt-5.6-sol");
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(body.input[0].role, "developer");
  assert.equal(body.input[0].id, undefined);
  assert.equal(body.input.length, 2);
  assert.equal(body.tools[0].name, "read");
  assert.equal(body.tools[0].function, undefined);
  assert.equal(body.tools[0].parameters.properties.path.pattern, undefined);
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  assert.equal(body.max_output_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.previous_response_id, undefined);
});

test("Codex registry aliases route to the proper upstream model", () => {
  assert.equal(upstreamModelId("codex/gpt-6-astra[1m]"), "gpt-6-astra");
  assert.equal(upstreamModelId("codex/gpt-5.6-luna-review"), "gpt-5.6-luna");
  assert.equal(upstreamModelId("codex/codex-auto-review"), "codex-auto-review");
  assert.equal(isResponsesLiteModel("codex/gpt-6-sol[1m]"), true);
  assert.equal(isResponsesLiteModel("codex/gpt-6-astra[1m]"), false);
});

test("Codex stateless replay retains encrypted reasoning, phase and native IDs exactly", () => {
  const outputItems = [
    { id: "rs_123", type: "reasoning", encrypted_content: "ciphertext", summary: [] },
    { id: "msg_123", type: "message", role: "assistant", phase: "commentary",
      content: [{ type: "output_text", text: "Inspecting" }] },
    { id: "fc_123", type: "function_call", call_id: "call_123", name: "read",
      arguments: "{}" },
  ];
  const incoming = structuredClone(outputItems);
  const request = toCodexRequest({
    model: "codex/gpt-6.1-sol",
    reasoning: { effort: "high" },
    input: [
      { role: "user", content: "Inspect files" },
      ...outputItems,
      { type: "function_call_output", call_id: "call_123", output: "ok" },
    ],
  });
  assert.deepEqual(request.input.slice(2, 5), incoming);
  assert.equal(request.input[2].encrypted_content, "ciphertext");
  assert.deepEqual(request.include, ["reasoning.encrypted_content"]);
  assert.equal(request.store, false);
  assert.deepEqual(outputItems, incoming, "must not mutate caller-owned items");
});

test("Responses Lite models put tools and instructions in developer prefix", () => {
  const request = toCodexRequest({
    model: "codex/gpt-6-luna[1m]",
    instructions: "Follow the user's directions.",
    input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
    tools: [{ type: "function", name: "read_file", parameters: {
      type: "object", properties: { path: { type: "string" } },
    } }],
    reasoning: { effort: "high" },
  });
  assert.equal(request.model, "gpt-6-luna");
  assert.equal(request.store, false);
  assert.equal(request.stream, true);
  assert.equal(request.input[0].type, "additional_tools");
  assert.equal(request.input[0].tools[0].name, "read_file");
  assert.equal(request.input[1].role, "developer");
  assert.equal(request.input[1].content[0].text, "Follow the user's directions.");
  assert.equal(request.input[2].role, "user");
  assert.equal(request.tools, null);
  assert.equal(request.instructions, "");
  assert.equal(request.reasoning.context, "all_turns");
  assert.equal(request.reasoning.summary, undefined);
  assert.equal(request.parallel_tool_calls, false);
  assert.deepEqual(request.include, ["reasoning.encrypted_content"]);
});

test("Gateway requires local key, preserves SSE, sends OAuth identity upstream", async () => {
  const calls = [];
  const credentials = {
    load: async () => null,
    status: () => ({ connected: true, account_id: "acct_test" }),
    access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
  };
  const gateway = createGateway({
    apiKey: KEY, port: 0, credentialManager: credentials,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response('event: response.output_text.delta\ndata: {"delta":"Hi"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const { endpoint } = await gateway.start();
  try {
    let response = await fetch(endpoint, { method: "POST", body: "{}" });
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);

    response = await fetch(endpoint, {
      method: "POST", headers: {
        Authorization: KEY, "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "codex/gpt-5.6-sol", input: "Say hi" }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.match(await response.text(), /response.output_text.delta/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://chatgpt.com/backend-api/codex/responses");
    assert.equal(calls[0].options.headers.Authorization, "Bearer oauth_test");
    assert.equal(calls[0].options.headers["ChatGPT-Account-ID"], "acct_test");
    assert.equal(JSON.parse(calls[0].options.body).store, false);

    response = await fetch(endpoint, {
      method: "POST", headers: {
        Authorization: "Bearer " + KEY, Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "codex/gpt-5.6-sol", input: "Hi" }),
    });
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
  } finally {
    await gateway.stop();
  }
});

test("Missing OAuth connection is a gateway error, never sent to upstream", async () => {
  const gateway = createGateway({
    apiKey: KEY, port: 0, credentialManager: {
      load: async () => null, status: () => ({ connected: false }),
      access: async () => { throw new Error("Codex OAuth login required"); },
    },
    fetchImpl: async () => { throw new Error("Must not run"); },
  });
  const { endpoint } = await gateway.start();
  try {
    const response = await fetch(endpoint, {
      method: "POST", headers: { Authorization: "Bearer " + KEY },
      body: JSON.stringify({ model: "codex/gpt-5.6-sol", input: "Hi" }),
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error.message, /login required/);
  } finally { await gateway.stop(); }
});

test("Gateway forwards every GPT-6.1 Sol reasoning level without downgrading it", async () => {
  const forwarded = [];
  const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const gateway = createGateway({
    apiKey: KEY, port: 0,
    credentialManager: {
      load: async () => null,
      status: () => ({ connected: true }),
      access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
    },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      forwarded.push(body.reasoning.effort);
      assert.equal(body.model, "gpt-6.1-sol");
      return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const { endpoint } = await gateway.start();
  try {
    for (const effort of efforts) {
      const response = await fetch(endpoint, {
        method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "Fixture", reasoning: { effort } }),
      });
      assert.equal(response.status, 200);
      await response.text();
    }
    assert.deepEqual(forwarded, efforts);
  } finally { await gateway.stop(); }
});
