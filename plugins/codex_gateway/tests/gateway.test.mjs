import test from "node:test";
import { is_hh_error } from "../../../package/error_contract/error.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createGateway } from "../dist/backend/plugin.public.mjs";
import { identifyLitePrefix, isResponsesLiteModel, serializeCodexWire, toCodexRequest, upstreamModelId } from "../dist/backend/websocket.mjs";

const KEY = "test-key-0123456789abcdef0123456789abcdef";

test("Codex Gateway defaults to HTTP/SSE without opening WebSocket", async () => {
  const saved = process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
  delete process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
  const requests = [];
  let gateway;
  try {
    gateway = createGateway({ apiKey: KEY, port: 0,
      WebSocketClass: class WebSocketForbidden {
        constructor() { throw new Error("HTTP default must not open a WebSocket"); }
      },
      credentialManager: {
        load: async () => null,
        status: () => ({ connected: true, activeAccountId: "account" }),
        access: async () => ({ token: "oauth-test", accountId: "account" }),
      },
      fetchImpl: async (_url, options) => {
        requests.push(options);
        return new Response('data: {"type":"response.completed"}\n\n', {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
  } finally {
    if (saved === undefined) delete process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
    else process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT = saved;
  }
  const { endpoint } = await gateway.start();
  try {
    const reply = await fetch(endpoint + "?hh_conversation_id=http-default", {
      method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "Test HTTP default" }),
    });
    assert.equal(reply.status, 200);
    assert.equal(await reply.text(), 'data: {"type":"response.completed"}\n\n');
    assert.equal(requests.length, 1, "one HTTP request and no WebSocket handshake");
    assert.equal(JSON.parse(requests[0].body).prompt_cache_key, "http-default");
  } finally { await gateway.stop(); }
});

test("Codex explicit HTTP transport preserves upstream SSE bytes and conversation identity", async () => {
  const saved = process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
  process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT = "http";
  const frames = [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_a","name":"read"}}\n\n',
    'data: {"type":"response.completed","response":{"id":"resp_a"}}\n\n',
  ];
  const calls = [];
  let gateway;
  try {
    gateway = createGateway({
      apiKey: KEY, port: 0,
      // Explicit HTTP mode must never construct an upstream WebSocket.
      WebSocketClass: class WebSocketForbidden {
        constructor() { throw new Error("Unexpected WebSocket upstream"); }
      },
      credentialManager: {
        load: async () => null,
        status: () => ({ connected: true, activeAccountId: "selected-account" }),
        access: async id => {
          assert.equal(id, "selected-account");
          return { token: "oauth-selected", accountId: "upstream-account" };
        },
      },
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return new Response(new ReadableStream({
          start(controller) {
            for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
            controller.close();
          },
        }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
      },
    });
  } finally {
    if (saved === undefined) delete process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT;
    else process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT = saved;
  }
  const { endpoint } = await gateway.start();
  try {
    for (const turn of ["First turn", "Tool result follows"]) {
      const response = await fetch(endpoint + "?hh_conversation_id=codex-http-sse-session", {
        method: "POST", headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-5.6-sol",
          input: [{ role: "user", content: turn }] }),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/event-stream/);
      assert.equal(await response.text(), frames.join(""),
        "HTTP/SSE forwards upstream bytes verbatim, including native function call events");
    }
    assert.equal(calls.length, 2, "each Harness turn uses one upstream HTTP request");
    for (const call of calls) {
      assert.equal(call.url, "https://chatgpt.com/backend-api/codex/responses");
      assert.equal(call.options.method, "POST");
      assert.equal(call.options.headers.Accept, "text/event-stream");
      assert.equal(call.options.headers.Authorization, "Bearer oauth-selected");
      assert.equal(call.options.headers["ChatGPT-Account-ID"], "upstream-account");
      assert.equal(call.options.headers["session-id"], "codex-http-sse-session");
      assert.equal(call.options.headers["thread-id"], "codex-http-sse-session");
      assert.equal(JSON.parse(call.options.body).prompt_cache_key, "codex-http-sse-session");
      assert.equal(JSON.parse(call.options.body).store, false);
      assert.equal(JSON.parse(call.options.body).stream, true);
    }
  } finally { await gateway.stop(); }
});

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
  assert.deepEqual(body.tools[1], { type: "image_generation", action: "auto" });
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  assert.equal(body.reasoning.effort, undefined,
    "Codex hosted image must not inherit an unsupported complexity from reasoning effort");
  assert.equal(body.max_output_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.previous_response_id, undefined);
});

test("Codex offers image generation automatically without forcing ordinary chat to generate images", () => {
  const original = { model: "codex/gpt-5.6-sol", input: "Explain how PNG files work" };
  const result = toCodexRequest(original);
  assert.deepEqual(result.tools, [{ type: "image_generation", action: "auto" }]);
  assert.equal(result.tool_choice, undefined, "model keeps the choice of whether to call a tool");
  assert.equal(original.tools, undefined, "request is shaped on a copy");

  const custom = { type: "image_generation", action: "edit", size: "auto" };
  const withOptions = toCodexRequest({ ...original, tools: [custom, { type: "function", name: "read" }] });
  assert.deepEqual(withOptions.tools.filter(tool => tool.type === "image_generation"), [custom],
    "do not replace user-specified image options or duplicate the hosted tool");
  assert.deepEqual(toCodexRequest({ ...original, tool_choice: "none" }).tools, undefined,
    "explicit tool disable must not be overridden by auto mode");
});

test("Codex auto image requests avoid provider-inherited complexity without hiding caller settings", () => {
  for (const model of ["codex/gpt-5.6-luna", "codex/gpt-5.6-sol", "codex/gpt-6.1-sol"]) {
    const original = { model, input: "Draw only if an illustration would help",
      reasoning: { effort: "high" } };
    const request = toCodexRequest(original);
    const lite = isResponsesLiteModel(model);
    const tools = lite ? request.input[0].tools : request.tools;
    assert.deepEqual(tools.filter(tool => tool.type === "image_generation"),
      [{ type: "image_generation", action: "auto" }]);
    assert.equal(request.reasoning.effort, undefined,
      "the Codex hosted image model rejects inherited complexity, even without a tool complexity field");
    assert.ok(request.include.includes("reasoning.encrypted_content"),
      "stateless encrypted reasoning must remain available for the next turn");
    assert.equal(original.reasoning.effort, "high", "never alter caller-owned reasoning settings");

    const textOnly = toCodexRequest({ ...original, tool_choice: "none" });
    assert.equal(textOnly.reasoning.effort, "high", "honor selected effort if image tools are disabled");
    assert.equal((lite ? textOnly.input[0].tools : textOnly.tools)?.some(
      tool => tool.type === "image_generation") ?? false, false);
  }
});

test("Codex Lite includes automatic image generation in its native developer tool prefix", () => {
  const lite = toCodexRequest({ model: "codex/gpt-6.1-sol", input: "Generate an illustration" });
  assert.deepEqual(lite.input[0].tools, [{ type: "image_generation", action: "auto" }]);
  assert.equal(lite.tools, null);
  assert.equal(lite.tool_choice, "auto");

  const originalPrefix = { type: "additional_tools", role: "developer",
    tools: [{ type: "function", name: "read", parameters: { type: "object" } }] };
  const original = structuredClone(originalPrefix);
  const replay = toCodexRequest({ model: "codex/gpt-6.1-sol", input: [
    originalPrefix, { role: "user", content: [{ type: "input_text", text: "Draw a sketch" }] },
  ] });
  assert.equal(replay.input.filter(item => item.type === "additional_tools").length, 1);
  assert.deepEqual(replay.input[0].tools[1], { type: "image_generation", action: "auto" });
  assert.deepEqual(originalPrefix, original, "do not mutate replayed caller data");
});

test("Codex Lite developer prefix IDs are stable per conversation and content", () => {
  const original = { model: "codex/gpt-6.1-sol", instructions: "Keep the history intact",
    input: [{ role: "user", content: "Hello" }],
    tools: [{ type: "function", name: "read", parameters: { type: "object" } }] };
  const build = (id, input = original) => identifyLitePrefix(toCodexRequest(input), id);
  const first = build("conversation_A");
  const next = build("conversation_A", { ...original, input: [
    ...original.input, { role: "user", content: "Another turn" }] });
  assert.match(first.input[0].id, /^at_[0-9a-f-]{36}$/);
  assert.match(first.input[1].id, /^msg_[0-9a-f-]{36}$/);
  assert.equal(first.input[0].id, next.input[0].id);
  assert.equal(first.input[1].id, next.input[1].id);
  assert.notEqual(first.input[0].id, build("conversation_B").input[0].id);
  assert.notEqual(first.input[0].id, build("conversation_A", { ...original,
    tools: [{ type: "function", name: "write", parameters: { type: "object" } }] }).input[0].id);
  assert.notEqual(first.input[1].id, build("conversation_A", { ...original,
    instructions: "Different instructions" }).input[1].id);
  assert.deepEqual(original.input, [{ role: "user", content: "Hello" }]);
  assert.equal(original.tools[0].id, undefined);
  const withoutOwner = toCodexRequest(original);
  assert.equal(withoutOwner.input[0].id, undefined,
    "provider prefix identity must be derived only from an explicit owner");
});

test("Codex cache prefix remains byte-identical after restoring equivalent JSON tool schemas", () => {
  const firstTool = { type: "function", name: "read", description: "Read files",
    parameters: { type: "object", properties: { path: { type: "string", description: "Path" },
      offset: { type: "integer" } }, required: ["path"] } };
  const restoredTool = { description: "Read files", name: "read", type: "function",
    parameters: { required: ["path"], properties: { offset: { type: "integer" },
      path: { description: "Path", type: "string" } }, type: "object" } };
  const build = tool => identifyLitePrefix(toCodexRequest({
    model: "codex/gpt-6.1-sol", instructions: "Same instructions",
    tools: [tool], input: [{ role: "user", content: "Request" }],
  }), "same-persisted-conversation");
  const original = build(firstTool);
  const restarted = build(restoredTool);
  assert.equal(original.input[0].id, restarted.input[0].id);
  assert.equal(original.input[1].id, restarted.input[1].id);
  assert.equal(serializeCodexWire(original.input.slice(0, 2)),
    serializeCodexWire(restarted.input.slice(0, 2)),
    "tool schema JSON key order cannot change the cached prefix");
});

test("Codex Full Responses also restores stable base instruction prefix", () => {
  const build = conversation => identifyLitePrefix(toCodexRequest({
    model: "codex/gpt-5.6-sol", instructions: "Common base instructions",
    tools: [{ type: "function", name: "read", parameters: { type: "object" } }],
    input: [{ role: "user", content: "Hello" }],
  }), conversation);
  const initial = build("saved-conversation");
  const afterRestart = build("saved-conversation");
  assert.equal(initial.input[0].type, "message");
  assert.equal(initial.input[0].role, "developer");
  assert.match(initial.input[0].id, /^msg_[0-9a-f-]{36}$/);
  assert.equal(initial.input[0].id, afterRestart.input[0].id);
  assert.equal(initial.instructions, undefined);
  assert.equal(initial.tools[0].name, "read", "Full Responses tools remain top-level");
  assert.notEqual(initial.input[0].id, build("another-conversation").input[0].id);
});

test("Codex Lite replayed developer tools keep order and do not lose new instructions", () => {
  const request = identifyLitePrefix(toCodexRequest({
    model: "codex/gpt-6.1-sol", instructions: "Resume instructions",
    input: [{ type: "additional_tools", role: "developer",
      tools: [{ type: "function", name: "read", parameters: { type: "object" } }] },
      { role: "user", content: "Continue" }],
  }), "saved-conversation");
  assert.equal(request.input[0].type, "additional_tools");
  assert.equal(request.input[1].role, "developer");
  assert.equal(request.input[1].content[0].text, "Resume instructions");
  assert.equal(request.input[2].role, "user");
  assert.match(request.input[0].id, /^at_[0-9a-f-]{36}$/);
  assert.match(request.input[1].id, /^msg_[0-9a-f-]{36}$/);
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

test("Codex Responses forwards DSL-generated assistant image output items unchanged", () => {
  const image = { type: "image_generation_call", id: "ig_local_a2f79f10b8beed4c",
    status: "completed", result: "AQIDBA==" };
  const request = toCodexRequest({
    model: "codex/gpt-5.6-luna",
    input: [{ role: "user", content: "Draw a diagram" }, image,
      { role: "user", content: "What did you draw?" }],
  });
  assert.deepEqual(request.input[1], image);
  assert.equal(request.input[1].type, "image_generation_call");
  assert.equal(request.input[1].id, image.id);
  assert.equal(request.input.some(item => item.role === "assistant"
    && Array.isArray(item.content)
    && item.content.some(part => part.type === "input_image")), false);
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

test("full Responses permits parallel tools and honors an explicit disable", () => {
  const base = {
    model: "codex/gpt-5.6-sol",
    input: [{ role: "user", content: [{ type: "input_text", text: "Read two files." }] }],
    tools: [{ type: "function", name: "read", parameters: { type: "object" } }],
  };
  assert.equal(toCodexRequest(base).parallel_tool_calls, true);
  assert.equal(toCodexRequest({ ...base, parallel_tool_calls: false }).parallel_tool_calls, false);
  assert.equal(toCodexRequest({ ...base, parallel_tool_calls: true }).parallel_tool_calls, true);
  assert.equal(toCodexRequest({ ...base, model: "codex/gpt-6.1-sol",
    parallel_tool_calls: true }).parallel_tool_calls, false);
});

test("Responses Lite forces parallel calls off even when caller requests them", () => {
  const base = {
    model: "codex/gpt-6.1-sol",
    input: [{ role: "user", content: [{ type: "input_text", text: "Read two files." }] }],
    tools: [{ type: "function", name: "read", parameters: { type: "object" } }],
  };
  for (const model of ["codex/gpt-6.1-sol", "codex/gpt-6-sol", "codex/gpt-6-luna[1m]"]) {
    assert.equal(toCodexRequest({ ...base, model }).parallel_tool_calls, false);
    assert.equal(toCodexRequest({ ...base, model, parallel_tool_calls: false }).parallel_tool_calls, false);
    assert.equal(toCodexRequest({ ...base, model, parallel_tool_calls: true }).parallel_tool_calls, false);
  }
});

test("Responses Lite removes unsupported JSON Schema negation from its wire copy only", () => {
  const base = JSON.parse(readFileSync(new URL(
    "../../../package/tools/src/tool_definitions.json", import.meta.url), "utf8"));
  const standard = JSON.parse(readFileSync(new URL(
    "../../../package/tools/src/tool_groups/standard.json", import.meta.url), "utf8"));
  const original = structuredClone(standard);
  // Exercise the legacy JSON Schema 'not' transform even when the current
  // production standard definitions no longer use that keyword.
  const tools = [...base, ...standard.map(item => {
    if (!["TerminalRun", "TerminalManager"].includes(item.function.name)) return item;
    return { ...item, function: { ...item.function,
      parameters: { ...item.function.parameters,
        not: item.function.parameters.not ?? { required: ["invalid_test_only_field"] } } } };
  })];
  const history = [
    { role: "user", content: [{ type: "input_text", text: "Load standard tools." }] },
    { type: "function_call", id: "fc_original", call_id: "call_original",
      name: "LoadTool", arguments: '{"group":"standard"}' },
    { type: "function_call_output", call_id: "call_original",
      output: '{"group":"standard","status":"loaded"}' },
  ];
  const lite = toCodexRequest({ model: "codex/gpt-6.1-sol", input: history, tools,
    reasoning: { effort: "high" } });
  const sentTools = lite.input[0].tools;
  assert.equal(sentTools.length, tools.length + 1);
  assert.deepEqual(sentTools.at(-1), { type: "image_generation", action: "auto" });
  assert.equal(lite.input[0].type, "additional_tools");
  assert.equal(lite.tools, null);
  assert.deepEqual(lite.input.slice(1), history);
  for (const name of ["TerminalRun", "TerminalManager"]) {
    const originalTool = tools.find(item => item.function.name === name);
    const sentTool = sentTools.find(item => item.name === name);
    assert.ok(Object.hasOwn(originalTool.function.parameters, "not"));
    assert.ok(sentTool);
    assert.equal(Object.hasOwn(sentTool.parameters, "not"), false);
    assert.deepEqual(sentTool.parameters.properties, originalTool.function.parameters.properties,
      "All tool inputs and their descriptions must be preserved");
    assert.deepEqual(sentTool.parameters.required, originalTool.function.parameters.required);
  }
  assert.deepEqual(standard, original, "Do not mutate canonical tool schemas");
  const normal = toCodexRequest({ model: "codex/gpt-5.6-sol", input: history, tools,
    reasoning: { effort: "high" } });
  assert.ok(normal.tools.find(item => item.name === "TerminalRun").parameters.not);
  assert.ok(normal.tools.find(item => item.name === "TerminalManager").parameters.not);
  // Every Lite model uses the same compatibility transform.
  for (const model of ["codex/gpt-6-sol", "codex/gpt-6-luna"]) {
    const request = toCodexRequest({ model, input: history, tools });
    assert.equal(Object.hasOwn(request.input[0].tools.find(item => item.name === "TerminalRun").parameters, "not"), false);
  }
});

test("Gateway requires local key, preserves SSE, sends OAuth identity upstream", async () => {
  const calls = [];
  const credentials = {
    load: async () => null,
    status: () => ({ connected: true, account_id: "acct_test" }),
    access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
  };
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off", credentialManager: credentials,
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

test("Gateway never shares implicit upstream session identity between independent requests", async () => {
  const forwarded = [];
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off",
    credentialManager: {
      load: async () => null,
      status: () => ({ connected: true }),
      access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
    },
    fetchImpl: async (_url, options) => {
      forwarded.push({ headers: options.headers, body: JSON.parse(options.body) });
      return new Response('data: {"type":"response.completed"}\n\n',
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const { endpoint } = await gateway.start();
  const send = async (payload) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  try {
    await send({ model: "codex/gpt-6.1-sol", input: "New conversation A" });
    await send({ model: "codex/gpt-6.1-sol", input: "New conversation B" });
    await send({ model: "codex/gpt-6.1-sol", input: "Continue A", prompt_cache_key: "conversation-a" });
    await send({ model: "codex/gpt-6.1-sol", input: "Continue A again", prompt_cache_key: "conversation-a" });
    assert.notEqual(forwarded[0].headers["session-id"], forwarded[1].headers["session-id"]);
    assert.notEqual(forwarded[0].headers["session-id"], forwarded[2].headers["session-id"]);
    assert.equal(forwarded[0].body.prompt_cache_key, undefined);
    assert.equal(forwarded[1].body.prompt_cache_key, undefined);
    assert.equal(forwarded[2].headers["session-id"], "conversation-a");
    assert.equal(forwarded[3].headers["session-id"], "conversation-a");
    assert.equal(forwarded[2].body.prompt_cache_key, "conversation-a");
    assert.equal(forwarded[3].body.prompt_cache_key, "conversation-a");
  } finally { await gateway.stop(); }
});

test("Gateway preserves the exact upstream failure when a stream breaks after HTTP headers", async () => {
  const credentials = {
    load: async () => null,
    status: () => ({ connected: true }),
    access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
  };
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off", credentialManager: credentials,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"type":"response.created"}\n\n'));
        setTimeout(() => controller.error(new Error("upstream SSE reader failed: ECONNRESET")), 5);
      },
    }), { headers: { "Content-Type": "text/event-stream" } }),
  });
  const { endpoint } = await gateway.start();
  try {
    const response = await fetch(endpoint, {
      method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "Say hi" }),
    });
    assert.equal(response.status, 200);
    const stream = await response.text();
    const last = stream.split("\n").find(line => line.startsWith("data: ") && line.includes("ECONNRESET"));
    assert.ok(last, stream);
    const event = JSON.parse(last.slice(6));
    assert.equal(event.type, "error");
    assert.ok(is_hh_error(event.error));
    assert.equal(event.error.message, "upstream SSE reader failed: ECONNRESET");
    assert.ok(event.error.data[0].stack.includes("ECONNRESET"), "original native diagnostics survive SSE");
  } finally { await gateway.stop(); }
});

test("Gateway does not replace an upstream connection failure with a generic message", async () => {
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off",
    credentialManager: {
      load: async () => null, status: () => ({ connected: true }),
      access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
    },
    fetchImpl: async () => { throw new Error("upstream connect ECONNREFUSED 127.0.0.1"); },
  });
  const { endpoint } = await gateway.start();
  try {
    const response = await fetch(endpoint, {
      method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "Say hi" }),
    });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.message, "upstream connect ECONNREFUSED 127.0.0.1");
  } finally { await gateway.stop(); }
});

test("Missing OAuth connection is a gateway error, never sent to upstream", async () => {
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off", credentialManager: {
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

test("Gateway preserves selected GPT-6.1 Sol effort for text-only requests and avoids hosted image complexity", async () => {
  const forwarded = [];
  const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const gateway = createGateway({
    apiKey: KEY, port: 0, websocketMode: "off",
    credentialManager: {
      load: async () => null,
      status: () => ({ connected: true }),
      access: async () => ({ token: "oauth_test", accountId: "acct_test" }),
    },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      forwarded.push({ effort: body.reasoning.effort,
        imageTool: body.input[0].tools.some(tool => tool.type === "image_generation"),
        encrypted: body.include?.includes("reasoning.encrypted_content") });
      assert.equal(body.model, "gpt-6.1-sol");
      assert.equal(body.parallel_tool_calls, false,
        "Codex Responses Lite upstream rejects parallel_tool_calls=true");
      return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const { endpoint } = await gateway.start();
  try {
    for (const toolChoice of ["none", "auto"]) {
      for (const effort of efforts) {
        const response = await fetch(endpoint, {
          method: "POST", headers: { Authorization: KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "codex/gpt-6.1-sol", input: "Fixture", reasoning: { effort },
            tool_choice: toolChoice }),
        });
        assert.equal(response.status, 200);
        await response.text();
      }
    }
    assert.deepEqual(forwarded.slice(0, efforts.length),
      efforts.map(effort => ({ effort, imageTool: false, encrypted: true })),
      "when no image can be called, the selected reasoning effort is preserved verbatim");
    assert.deepEqual(forwarded.slice(efforts.length),
      efforts.map(() => ({ effort: undefined, imageTool: true, encrypted: true })),
      "on Codex OAuth auto-image turns, omit unsupported inherited complexity but keep encrypted reasoning");
  } finally { await gateway.stop(); }
});
