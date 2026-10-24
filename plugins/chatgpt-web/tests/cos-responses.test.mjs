import { test } from "node:test";
import assert from "node:assert/strict";
import { CosResponses, COS_MODEL, createCosGateway, decodeCosAnswer } from "../src/cos-responses.mjs";
import { COS_NATIVE_MODEL } from "../src/cos-responses.mjs";
import { createMcpHandler, relayPortForToken } from "../src/mcp-stdio.mjs";

const echo = { type: "function", name: "EchoProbe", description: "Echo a value", parameters: {
  type: "object", required: ["value"], additionalProperties: false, properties: { value: { type: "string" } },
} };

test("text directives are parsed only for whitelisted Session V2 tools and fully validated parameters", () => {
  assert.deepEqual(decodeCosAnswer("HH_CALL:EchoProbe:value=PONG", [echo]),
    { kind: "tool_call", name: "EchoProbe", arguments: '{"value":"PONG"}' });
  assert.deepEqual(decodeCosAnswer("PONG", [echo]), { kind: "final", text: "PONG" });
  assert.throws(() => decodeCosAnswer("HH_CALL:EchoProbe:", [echo]), /failed Session V2 schema/);
  assert.throws(() => decodeCosAnswer("HH_CALL:Shell:command=echo", [echo]), /unregistered/);
  assert.throws(() => decodeCosAnswer("HH_CALL:EchoProbe:value=a&value=b", [echo]), /duplicate/);
  assert.throws(() => decodeCosAnswer("HH_CALL:EchoProbe:other=x", [echo]), /Unknown/);
  assert.throws(() => decodeCosAnswer("HH_CALL:EchoProbe", [echo]), /Incomplete/);
  assert.throws(() => decodeCosAnswer("HH_CALL:EchoProbe:value=a\nExtra", [echo]), /Incomplete/);
});

test("COS transport waits for a durable sent receipt and completed assistant turn", async () => {
  let posted = null;
  let polls = 0;
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) { posted = args; return { input: { id: "bd32001e-7245-478f-a79e-5f4331c4f6aa" } }; },
    async inputs() { ++polls; return { inputs: [{ id: "bd32001e-7245-478f-a79e-5f4331c4f6aa",
      state: polls === 1 ? "browser" : "sent", delivery: polls === 1 ? "pending" : "sent",
      deliveredSessionId: "2026-10-20-a1b2c3" }] }; },
    async sessionEvents() { return { events: [{ kind: "assistant_message", final: true,
      message: { text: "HH_CALL:EchoProbe:value=PONG" } }, { kind: "turn_end" }] }; },
  };
  const client = new CosResponses({ cos: fake, sleep: async () => {}, pollMs: 0 });
  const result = await client.complete({ model: COS_MODEL, input: [{ role: "user", content: "echo PONG" }], tools: [echo] });
  assert.equal(result.kind, "tool_call");
  assert.equal(result.usage?.["_hh_estimated"], true);
  assert.ok(result.usage?.total_tokens > 2);
  assert.equal(polls, 2);
  assert.equal(posted.allowExternalSend, true);
  assert.match(posted.text, /HH_CALL:EchoProbe:value=PONG/);
  assert.match(posted.text, /EchoProbe/);
});

test("COS provider fails closed for unconfirmed and failed deliveries", async () => {
  const base = { transportStatus: async () => ({ deliveryReady: true }),
    sendInput: async () => ({ input: { id: "bd32001e-7245-478f-a79e-5f4331c4f6aa" } }),
    sessionEvents: async () => { throw new Error("must not read an unsent session"); },
  };
  const failed = new CosResponses({ cos: { ...base, inputs: async () => ({ inputs: [{ id: "bd32001e-7245-478f-a79e-5f4331c4f6aa", state: "cancelled", error: "Not sent" }] }) } });
  await assert.rejects(() => failed.complete({ input: "test", tools: [echo] }), /delivery failed/);
  const missing = new CosResponses({ cos: { ...base, inputs: async () => ({ inputs: [] }) } });
  await assert.rejects(() => missing.complete({ input: "test" }), /disappeared/);
  const disabled = new CosResponses({ cos: { ...base, transportStatus: async () => ({ deliveryReady: false, blockingReason: "extension_offline" }) } });
  await assert.rejects(() => disabled.complete({ input: "test" }), /extension_offline/);
});

test("opt-in localhost COS gateway produces native Responses tool call and next-turn model answer", async () => {
  const key = "z".repeat(43);
  const received = [];
  const cos = { async complete(body) {
    received.push(body);
    if (!body.input.some(item => item.type === "function_call_output")) return { kind: "tool_call", name: "EchoProbe", arguments: '{"value":"PONG"}' };
    return { kind: "final", text: "Real Session V2 tool result received" };
  } };
  const gateway = createCosGateway({ port: 0, key, cos });
  const started = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const body = { model: COS_MODEL, stream: true, tools: [echo], input: [{ role: "user", content: "Echo PONG" }] };
  try {
    const denied = await fetch(started.endpoint, { method: "POST", body: JSON.stringify(body) });
    assert.equal(denied.status, 401);
    const first = await fetch(started.endpoint, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(first.status, 200);
    const frames = await first.text();
    assert.match(frames, /response\.output_item\.done/);
    assert.match(frames, /response\.completed/);
    const completion = JSON.parse(frames.split("\n\n").find(s => s.startsWith("event: response.completed")).match(/^data: (.+)$/m)[1]);
    assert.equal(completion.response.usage["_hh_estimated"], true);
    assert.ok(completion.response.usage.total_tokens > 0);
    const item = JSON.parse(frames.split("\n\n").find(s => s.startsWith("event: response.output_item.done")).match(/^data: (.+)$/m)[1]).item;
    assert.equal(item.name, "EchoProbe");
    assert.equal(item.type, "function_call");
    const next = await fetch(started.endpoint, { method: "POST", headers,
      body: JSON.stringify({ ...body, input: [...body.input, { type: "function_call", call_id: item.call_id,
        name: item.name, arguments: item.arguments },
      { type: "function_call_output", call_id: item.call_id, output: "PONG" }] }) });
    assert.equal(next.status, 200);
    assert.match(await next.text(), /Real Session V2 tool result received/);
    assert.equal(received.length, 2);
  } finally { await gateway.stop(); }
});

test("COS-native routes an actual MCP harness_call to the Session V2 Responses tool roundtrip", async () => {
  const key = "n".repeat(43);
  const sid = "2026-10-20-a1b2c3";
  const inputId = "bd32001e-7245-478f-a79e-5f4331c4f6aa";
  const turnId = "turn-cos-native-1";
  let stage = "before";
  let gatewayUrl;
  let pendingMcp;
  let submitted;
  let submittedPrompt = "";
  const observed = [];
  const cos = {
    async transportStatus() { return { deliveryReady: true }; },
    async sessionEvents(sessionId, { from, limit }) {
      assert.equal(sessionId, sid);
      return { total: observed.length, events: observed.slice(from, from + limit) };
    },
    async sendInput(args) {
      submitted = args;
      submittedPrompt = args.text;
      stage = "sent";
      observed.push({ kind: "user_message", turnId: "distinct-user-id", message: { text: submittedPrompt } },
        { kind: "turn_start", turnId });
      const token = /turn_token=(hhcos_[a-zA-Z0-9_-]+)/.exec(args.text)?.[1];
      assert.ok(token, "A native MCP token must be given to the model");
      assert.doesNotMatch(args.text, /HH_CALL:EchoProbe/);
      assert.equal(relayPortForToken(token), 20132);
      pendingMcp = (async () => {
        const call = await fetch(gatewayUrl + "/_hh/mcp/call", {
          method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ turn_token: token, tool_name: "EchoProbe", arguments: { value: "PONG" } }),
        });
        assert.equal(call.status, 200);
        const result = await call.json();
        assert.match(result.content[0].text, /^PONG from Session V2/);
        assert.match(result.content[0].text, /current request tools/);
        observed.push({ kind: "assistant_message", turnId, final: true,
          message: { text: "Tool returned PONG from Session V2" } }, { kind: "turn_end", turnId });
        stage = "completed";
      })();
      return { input: { id: inputId, sessionId: sid } };
    },
    async inputs() { return { inputs: [{ id: inputId, state: stage === "before" ? "queued" : "sent",
      delivery: stage === "before" ? "pending" : "sent", deliveredSessionId: sid }] }; },
  };
  const gateway = createCosGateway({ port: 0, key, cos: new CosResponses({ cos, pollMs: 1 }),
    nativeMcp: true, sessionId: sid });
  const started = await gateway.start();
  gatewayUrl = new URL(started.endpoint).origin;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const request = { model: COS_NATIVE_MODEL, stream: true, tools: [echo], input: [{ role: "user", content: "Echo PONG" }] };
  try {
    const first = await fetch(started.endpoint, { method: "POST", headers, body: JSON.stringify(request) });
    assert.equal(first.status, 200);
    const firstSse = await first.text();
    const frame = firstSse.split("\n\n").find(s => s.startsWith("event: response.output_item.done"));
    const item = JSON.parse(frame.match(/^data: (.+)$/m)[1]).item;
    assert.equal(item.type, "function_call");
    assert.equal(item.name, "EchoProbe");
    assert.equal(item.arguments, '{"value":"PONG"}');
    const firstDone = firstSse.split("\n\n").find(s => s.startsWith("event: response.completed"));
    const firstUsage = JSON.parse(firstDone.match(/^data: (.+)$/m)[1]).response.usage;
    assert.equal(firstUsage._hh_estimated, true);
    assert.ok(firstUsage.total_tokens > 0);
    assert.equal(submitted.sessionId, sid);
    const second = await fetch(started.endpoint, { method: "POST", headers,
      body: JSON.stringify({ ...request, input: [...request.input,
        { type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments },
        { type: "function_call_output", call_id: item.call_id, output: "PONG from Session V2" }] }) });
    assert.equal(second.status, 200);
    const secondSse = await second.text();
    assert.match(secondSse, /Tool returned PONG from Session V2/);
    assert.match(secondSse, /event: response.completed/);
    assert.ok(!secondSse.includes("HH_CALL:"));
    await pendingMcp;
    assert.equal(stage, "completed");
  } finally { await gateway.stop(); }
});

test("COS-native completes LoadTool -> read -> final answer across three real SSE requests", async () => {
  const key = "r".repeat(43);
  const sid = "2026-10-20-native-loop";
  const inputId = "ab12cd34-1234-4234-8234-ab12cd34ab12";
  const conversationId = "test-loop-1";
  const model = COS_NATIVE_MODEL;
  const loadTool = { type: "function", name: "LoadTool", parameters: {
    type: "object", properties: { group: { type: "string" } }, required: ["group"] } };
  const readTool = { type: "function", name: "read", parameters: {
    type: "object", properties: { reads: { type: "array", minItems: 1, items: {
      type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"],
    } } }, required: ["reads"] } };
  let gatewayUrl, prompt = "", nextPos = 0;
  const events = [];
  const store = { async lock() { return () => {}; },
    async getState() { return { active: null, segments: [], pendingSummary: null }; },
    async set(_id, actual) { assert.equal(actual, sid); } };
  const cos = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) {
      prompt = args.text;
      events.push({ kind: "user_message", inputId, position: ++nextPos,
        message: { text: prompt, chars: prompt.length } },
      { kind: "turn_start", turnId: "model-turn", position: ++nextPos });
      return { input: { id: inputId } };
    },
    async inputs() { return { inputs: [{ id: inputId, state: "sent", delivery: "sent",
      deliveredSessionId: sid }] }; },
    async sessionEvents(_sid, { from }) { return { total: events.length,
      events: events.filter(x => x.position >= from) }; },
  };
  const gateway = createCosGateway({ port: 0, key, cos: new CosResponses({ cos, pollMs: 1 }),
    nativeMcp: true, conversationStore: store });
  const { endpoint } = await gateway.start();
  gatewayUrl = new URL(endpoint).origin;
  const target = `${endpoint}?hh_conversation_id=${conversationId}`;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const mcp = createMcpHandler({ invokeTool: async args => {
    const response = await fetch(gatewayUrl + "/_hh/mcp/call", { method: "POST", headers,
      body: JSON.stringify(args) });
    assert.equal(response.status, 200);
    return response.json();
  } });
  async function post(body) {
    return fetch(target, { method: "POST", headers,
      body: JSON.stringify({ model, stream: true, ...body }) });
  }
  function parseCall(sse, expected) {
    const raw = sse.split("\n\n").find(x => x.startsWith("event: response.output_item.done") &&
      x.includes('"type":"function_call"'));
    assert.ok(raw, `Expected Responses native call ${expected}`);
    const item = JSON.parse(raw.match(/^data: (.+)$/m)[1]).item;
    assert.equal(item.name, expected);
    return item;
  }
  try {
    const first = await post({ input: "Read README.md", tools: [loadTool] });
    assert.equal(first.status, 200);
    const token = prompt.match(/turn_token=(hhcos_[A-Za-z0-9_-]+)/)?.[1];
    assert.ok(token);
    const catalog = (await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
    assert.ok(catalog.some(x => x.name === "hh_read"));
    const loadPending = mcp({ jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "hh_LoadTool", arguments: { turn_token: token,
        arguments: { group: "standard" } } } });
    const firstText = await first.text();
    assert.match(firstText, /response.completed/);
    const loaded = parseCall(firstText, "LoadTool");
    const second = await post({ tools: [loadTool, readTool],
      input: [{ type: "function_call_output", call_id: loaded.call_id,
        output: '{"status":"loaded"}' }] });
    assert.equal(second.status, 200);
    const loadedText = (await loadPending).result.content[0].text;
    assert.match(loadedText, /"read"/);
    assert.match(loadedText, /"reads"/);
    const readPending = mcp({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "hh_read", arguments: { turn_token: token,
        arguments: { reads: [{ filePath: "README.md" }] } } } });
    const secondText = await second.text();
    assert.match(secondText, /response.completed/);
    const calledRead = parseCall(secondText, "read");
    const third = await post({ tools: [loadTool, readTool],
      input: [{ type: "function_call_output", call_id: calledRead.call_id,
        output: "# README contents" }] });
    assert.equal(third.status, 200);
    assert.match((await readPending).result.content[0].text, /README contents/);
    events.push({ kind: "assistant_message", position: ++nextPos, turnId: "model-turn",
      messageId: "answer-after-read", final: false, message: { text: "Read" } });
    await new Promise(resolve => setTimeout(resolve, 10));
    events.push({ kind: "assistant_message", position: ++nextPos, turnId: "model-turn",
      messageId: "answer-after-read", final: true, message: { text: "Read README.md successfully" } },
    { kind: "turn_end", position: ++nextPos, turnId: "model-turn", outcome: "completed" });
    const finalText = await third.text();
    assert.match(finalText, /"delta":"Read README.md successfully"/);
    assert.match(finalText, /response.completed/);
    assert.doesNotMatch(finalText, /response.failed/);
  } finally { await gateway.stop(); }
});

test("COS-native rejects overlapping Session V2 turns targeting the same ChatGPT conversation", async () => {
  const key = "x".repeat(43);
  const sid = "2026-10-20-a1b2c3";
  let calls = 0;
  let complete;
  const answer = new Promise(resolve => { complete = resolve; });
  const cos = { async complete() { calls++; return answer; } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true, sessionId: sid });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const request = { model: COS_NATIVE_MODEL, stream: true, input: [{ role: "user", content: "hello" }],
    tools: [echo] };
  try {
    const first = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(request) });
    assert.equal(first.status, 200);
    const second = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(request) });
    assert.equal(second.status, 409);
    assert.match(await second.text(), /already serving/);
    assert.equal(calls, 1);
    complete({ kind: "final", text: "hello", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    assert.match(await first.text(), /response.completed/);
  } finally { complete({ kind: "final", text: "hello" }); await gateway.stop(); }
});

test("COS-native auto routing uses delivered sessions and correlates overlapping turns by exact user message", async () => {
  const deliveries = new Map();
  const uuids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const sessions = ["2026-10-20-autoaaaa", "2026-10-20-autobbbb"];
  let count = 0;
  const cos = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) {
      assert.equal(args.allowExternalSend, true);
      assert.equal(args.sessionId, undefined, "Auto mode must not pin COS to a previous chat");
      const index = count++;
      const id = uuids[index];
      const sid = sessions[index];
      const turnId = `target-turn-${index}`;
      deliveries.set(id, { id, sid, prompt: args.text, turnId,
        events: [
          { kind: "user_message", turnId: "old-turn", message: { text: "unrelated" } },
          { kind: "assistant_message", turnId: "old-turn", final: true, message: { text: "WRONG old answer" } },
          { kind: "turn_end", turnId: "old-turn" },
          { kind: "user_message", turnId, message: { text: args.text } },
          { kind: "turn_start", turnId },
          { kind: "assistant_message", turnId, final: true,
            message: { text: index === 0 ? "ALPHA" : "BETA" } },
          { kind: "turn_end", turnId },
          { kind: "assistant_message", turnId: "another-turn", final: true,
            message: { text: "WRONG newer answer" } },
          { kind: "turn_end", turnId: "another-turn" },
        ] });
      return { input: { id, sessionId: id } };
    },
    async inputs() { return { inputs: [...deliveries.values()].map(x => ({ id: x.id,
      state: "sent", delivery: "sent", deliveredSessionId: x.sid })) }; },
    async sessionEvents(sid, { from, limit }) {
      const row = [...deliveries.values()].find(x => x.sid === sid);
      assert.ok(row, "Only the confirmed delivered session can be read");
      return { total: row.events.length, events: row.events.slice(from, from + limit) };
    },
  };
  const provider = new CosResponses({ cos, pollMs: 0, sleep: async () => {} });
  const [a, b] = await Promise.all([
    provider.complete({ model: COS_NATIVE_MODEL, input: "Request alpha" }, null, { nativeMcp: true }),
    provider.complete({ model: COS_NATIVE_MODEL, input: "Request beta" }, null, { nativeMcp: true }),
  ]);
  assert.equal(a.kind, "final");
  assert.equal(a.text, "ALPHA");
  assert.equal(b.text, "BETA");
  assert.equal(count, 2);
});

test("COS-native auto fails closed when delivered session contains no matching user prompt", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const controller = new AbortController();
  let polls = 0;
  const cos = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) {
      assert.equal(args.sessionId, undefined);
      return { input: { id } };
    },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent",
      deliveredSessionId: "2026-10-20-wrongchat" }] }; },
    async sessionEvents() { return { events: [
      { kind: "user_message", turnId: "unrelated", message: { text: "not the submitted prompt" } },
      { kind: "assistant_message", turnId: "unrelated", final: true, message: { text: "wrong reply" } },
      { kind: "turn_end", turnId: "unrelated" },
    ] }; },
  };
  const provider = new CosResponses({ cos, pollMs: 0,
    sleep: async () => { if (++polls === 4) controller.abort(); } });
  await assert.rejects(() => provider.complete({ model: COS_NATIVE_MODEL, input: "request" },
    controller.signal, { nativeMcp: true }), /cancelled/);
  assert.ok(polls >= 4, "an unrelated turn must never produce a successful response");
});

test("COS-native auto gateway allows concurrent distinct Harness requests", async () => {
  const key = "a".repeat(43);
  const deferred = [];
  const cos = { async complete(body, _signal, options) {
    assert.equal(options.nativeMcp, true);
    assert.equal(options.sessionId, undefined);
    return new Promise(resolve => deferred.push({ body, resolve }));
  } };
  const conversationStore = { async lock() { return () => {}; },
    async getState() { return { active: null, segments: [], pendingSummary: null }; } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true, conversationStore });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const mk = (input, hh_conversation_id) => ({ model: COS_NATIVE_MODEL, stream: true, input,
    hh_conversation_id, tools: [echo] });
  try {
    const first = await fetch(endpoint, { method: "POST", headers,
      body: JSON.stringify(mk("First conversation", "first-hh-id")) });
    const second = await fetch(endpoint, { method: "POST", headers,
      body: JSON.stringify(mk("Second conversation", "second-hh-id")) });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    // Wait for both COS calls to enter, then finish in reverse order.
    for (let i = 0; i < 50 && deferred.length !== 2; i++) await new Promise(r => setTimeout(r, 1));
    assert.equal(deferred.length, 2);
    deferred[1].resolve({ kind: "final", text: "SECOND", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    deferred[0].resolve({ kind: "final", text: "FIRST", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    const [one, two] = await Promise.all([first.text(), second.text()]);
    assert.match(one, /FIRST/);
    assert.doesNotMatch(one, /SECOND/);
    assert.match(two, /SECOND/);
    assert.doesNotMatch(two, /FIRST/);
  } finally {
    for (const item of deferred) item.resolve({ kind: "final", text: "cleanup" });
    await gateway.stop();
  }
});

test("COS-native recognizes truncated user messages, distinct COS turn IDs, and mutable assistant snapshots", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const sid = "2026-10-20-truncated";
  let savedPrompt = "";
  let polls = 0;
  const chunks = [];
  const cos = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) { savedPrompt = args.text; return { input: { id, sessionId: id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent", deliveredSessionId: sid }] }; },
    async sessionEvents(actualSid, { from, limit }) {
      assert.equal(actualSid, sid);
      polls++;
      const events = [
        { kind: "user_message", turnId: "user-message-id-NOT-model-turn",
          message: { text: savedPrompt.slice(0, 4000), chars: savedPrompt.length, truncated: true } },
        { kind: "turn_start", turnId: "g-real-model-turn" },
        { kind: "assistant_message", turnId: "g-real-model-turn", messageId: "live-message",
          final: false, state: "streaming", message: { text: polls === 1 ? "hello" : "hello world" } },
      ];
      if (polls >= 3) events.push(
        { kind: "assistant_message", turnId: "g-real-model-turn", messageId: "final-message",
          final: true, state: "final", message: { text: "FINAL" } },
        { kind: "turn_end", turnId: "g-real-model-turn" },
      );
      return { events: events.slice(from, from + limit), total: events.length };
    },
  };
  const provider = new CosResponses({ cos, pollMs: 0, sleep: async () => {} });
  const result = await provider.complete({ model: COS_NATIVE_MODEL,
    input: "A".repeat(12000) }, null, { nativeMcp: true, onText: x => chunks.push(x) });
  assert.equal(result.text, "FINAL");
  assert.deepEqual(chunks.map(x => x.text), ["hello", "hello world", "hello world", "FINAL"]);
  assert.ok(polls >= 3);
});

test("COS-native streams and completes when COS collapses a large transient event set into a final snapshot", async () => {
  const id = "55555555-5555-4555-8555-555555555555";
  const sid = "2026-10-20-collapsed";
  let prompt = "", polls = 0;
  const seen = [];
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) { prompt = args.text; return { input: { id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent", deliveredSessionId: sid }] }; },
    async sessionEvents(actual, { from }) {
      assert.equal(actual, sid);
      polls++;
      const shared = [
        { kind: "user_message", inputId: id, position: 1,
          message: { text: prompt, chars: prompt.length, truncated: false } },
        { kind: "turn_start", position: 4, turnId: "model-collapsing" },
      ];
      const live = polls === 1
        ? [...shared, { kind: "assistant_message", position: 5, turnId: "model-collapsing",
          messageId: "work", final: false, message: { text: "Working" } },
        ...Array.from({ length: 45 }, (_, i) => ({ kind: "page_tool", position: i + 15,
          turnId: "model-collapsing" }))]
        : [...shared, { kind: "assistant_message", position: 7, turnId: "model-collapsing",
          messageId: "answer", final: true, message: { text: "Answer" } },
        { kind: "turn_end", position: 61, turnId: "model-collapsing" }];
      // COS's `from` uses the event position, not the transient event count.
      const selected = live.filter(x => x.position >= from);
      return { events: selected, total: live.length };
    },
  };
  const result = await new CosResponses({ cos: fake, pollMs: 0, sleep: async () => {} })
    .complete({ input: "Reply once" }, undefined, { nativeMcp: true, onText: x => seen.push(x.text) });
  assert.equal(result.text, "Answer");
  assert.deepEqual(seen, ["Working", "Answer"]);
  assert.equal(polls, 2);
});

test("COS-native reused chat bases the next turn on event positions, not event count", async () => {
  const id = "66666666-6666-4666-8666-666666666666";
  const sid = "2026-10-20-reused";
  let submitted = false;
  const old = [{ kind: "user_message", position: 1, turnId: "old-user", message: { text: "Old question" } },
    { kind: "turn_end", position: 50, turnId: "old-model" }];
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput() { submitted = true; return { input: { id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent", deliveredSessionId: sid }] }; },
    async sessionEvents(actual, { from }) {
      assert.equal(actual, sid);
      const events = submitted ? [...old, { kind: "user_message", inputId: id, position: 51 },
        { kind: "turn_start", position: 60, turnId: "new-model" },
        { kind: "assistant_message", position: 52, turnId: "new-model", messageId: "new-answer",
          final: true, message: { text: "New reply" } },
        { kind: "turn_end", position: 72, turnId: "new-model" }] : old;
      return { total: events.length, events: events.filter(x => x.position >= from) };
    },
  };
  const answer = await new CosResponses({ cos: fake, pollMs: 0, sleep: async () => {} })
    .complete({ input: "New question" }, undefined, { nativeMcp: true, sessionId: sid });
  assert.equal(answer.text, "New reply");
});

test("COS-native completes a receipt-correlated turn when COS drops turn_start and final=true", async () => {
  const id = "77777777-7777-4777-8777-777777777777";
  const sid = "2026-10-20-no-start-final";
  let prompt = "", polls = 0;
  const snapshots = [];
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput({ text }) { prompt = text; return { input: { id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent",
      deliveredSessionId: sid, createdAt: 1000 }] }; },
    async sessionEvents(_sid, { from }) {
      polls++;
      const events = [{ kind: "user_message", position: 1, inputId: id, message: { text: prompt } },
        { kind: "assistant_message", position: 2, turnId: "new-model-turn", messageId: "m-1",
          final: false, seq: 15, message: { text: "Answered" } },
        { kind: "turn_end", position: 3, turnId: "new-model-turn", outcome: "completed" }];
      return { events: events.filter(x => x.position >= from), total: events.length };
    },
  };
  const answer = await new CosResponses({ cos: fake, pollMs: 0, sleep: async () => {} })
    .complete({ input: "Question" }, undefined, { nativeMcp: true, onText: x => snapshots.push(x) });
  assert.equal(answer.text, "Answered");
  assert.equal(snapshots.at(-1).final, true);
  assert.equal(polls, 2);
});

test("COS-native can finalize a streaming snapshot after verified session completion without turn_end", async () => {
  const id = "88888888-8888-4888-8888-888888888888";
  const sid = "2026-10-20-no-turn-end";
  let prompt, polls = 0;
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput({ text }) { prompt = text; return { input: { id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent",
      deliveredSessionId: sid, createdAt: 1000 }] }; },
    async sessionEvents(_sid, { from }) {
      polls++;
      const events = [{ kind: "user_message", inputId: id, position: 1, message: { text: prompt } },
        { kind: "turn_start", turnId: "new-model", position: 2 },
        { kind: "assistant_message", turnId: "new-model", messageId: "live-1", position: 3,
          final: false, message: { text: "Final text but stale COS snapshot" } }];
      return { total: events.length, events: events.filter(x => x.position >= from) };
    },
    async session() { return { session: { activeTurnId: null,
      lastTurnOutcome: "completed", lastTurnEndAt: 1100 } }; },
  };
  const answer = await new CosResponses({ cos: fake, pollMs: 0, sleep: async () => {} })
    .complete({ input: "Question" }, undefined, { nativeMcp: true });
  assert.equal(answer.text, "Final text but stale COS snapshot");
  assert.equal(polls, 2);
});

test("COS-native does not complete a new request using stale previous session completion", async () => {
  const id = "99999999-9999-4999-8999-999999999999";
  let clock = 0, prompt = "";
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput({ text }) { prompt = text; return { input: { id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent",
      deliveredSessionId: "2026-10-20-stale", createdAt: 2000 }] }; },
    async sessionEvents() { return { events: [
      { kind: "user_message", inputId: id, message: { text: prompt } },
      { kind: "turn_start", turnId: "this-turn" },
      { kind: "assistant_message", turnId: "this-turn", messageId: "m", final: false,
        message: { text: "Not finished yet" } },
    ] }; },
    async session() { return { session: { activeTurnId: null, lastTurnOutcome: "completed",
      lastTurnEndAt: 1999 } }; },
  };
  const controller = new AbortController();
  let retries = 0;
  const model = new CosResponses({ cos: fake, pollMs: 0,
    now: () => clock, sleep: async () => {
      clock += 10;
      if (++retries === 4) controller.abort();
    } });
  await assert.rejects(() => model.complete({ input: "Question" }, controller.signal,
    { nativeMcp: true }), /cancelled/);
});

test("COS model never expires while a Session V2 MCP tool runs for an extended period", async () => {
  const id = "a1234567-1234-4234-8234-123456789abc";
  const sid = "2026-10-20-slow-tool";
  let submittedPrompt = "";
  let clock = 0, polls = 0, waitingForTool = false;
  const events = [{ kind: "user_message", inputId: id, position: 1,
    message: { get text() { return submittedPrompt; } } },
  { kind: "turn_start", position: 2, turnId: "model-wait" }];
  const fake = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput({ text }) { submittedPrompt = text; waitingForTool = true;
      return { input: { id } }; },
    async inputs() { return { inputs: [{ id, state: "sent", delivery: "sent", deliveredSessionId: sid }] }; },
    async sessionEvents(_sid, { from }) {
      polls++;
      if (polls >= 9) waitingForTool = false;
      const final = polls < 9 ? [] : [
        { kind: "assistant_message", position: 3, messageId: "answer", turnId: "model-wait",
          final: true, message: { text: "Tool finished, here's your answer" } },
        { kind: "turn_end", position: 4, turnId: "model-wait", outcome: "completed" }];
      return { total: events.length + final.length,
        events: [...events, ...final].filter(x => x.position >= from) };
    },
  };
  const provider = new CosResponses({ cos: fake, pollMs: 0,
    now: () => clock, sleep: async () => { clock += 180_000; } });
  const result = await provider.complete({ input: "Read a file" }, undefined,
    { nativeMcp: true, isToolPending: () => waitingForTool });
  assert.equal(result.text, "Tool finished, here's your answer");
  assert.ok(clock > 1_000_000,
    "model remained active through simulated minutes without a bridge-owned deadline");
});

test("COS-native forwards partial assistant text over SSE before the COS turn finishes", async () => {
  const key = "s".repeat(43);
  let finish;
  const pause = new Promise(resolve => { finish = resolve; });
  const cos = { async complete(_body, _signal, opts) {
    opts.onText({ messageId: "progress", text: "Hello", final: false });
    await pause;
    opts.onText({ messageId: "progress", text: "Hello world", final: true });
    return { kind: "final", text: "Hello world",
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    bufferFinalText: false,
    conversationStore: { async lock() { return () => {}; },
      async getState() { return { active: null, segments: [], pendingSummary: null }; } } });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  try {
    const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({
      model: COS_NATIVE_MODEL, stream: true, input: "Stream this answer", tools: [],
      hh_conversation_id: "stream-hh-id",
    }) });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    let beforeFinal = "";
    for (let i = 0; i < 5; i++) {
      const next = await reader.read();
      assert.equal(next.done, false);
      beforeFinal += new TextDecoder().decode(next.value);
      if (beforeFinal.includes('"delta":"Hello"')) break;
    }
    assert.match(beforeFinal, /response.output_text.delta/);
    assert.match(beforeFinal, /"delta":"Hello"/);
    assert.doesNotMatch(beforeFinal, /response.completed/);
    finish();
    let tail = "";
    for (;;) { const next = await reader.read(); if (next.done) break; tail += new TextDecoder().decode(next.value); }
    assert.match(tail, /"delta":" world"/);
    assert.match(tail, /response.completed/);
  } finally { finish(); await gateway.stop(); }
});

test("native HTTP endpoint drains a large immediate COS answer gradually before response.completed", async () => {
  const key = "p".repeat(43);
  const answer = ("Đây là một câu trả lời dài. ").repeat(28) + "KẾT THÚC";
  const cos = { async complete(_req, _signal, opts) {
    opts.onText({ messageId: "reply", text: answer, final: true });
    return { kind: "final", text: answer,
      usage: { input_tokens: 2, output_tokens: 90, total_tokens: 92 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    deltaCharacters: 24, deltaIntervalMs: 12,
    conversationStore: { async lock() { return () => {}; },
      async getState() { return { active: null, segments: [], pendingSummary: null }; } } });
  const { endpoint } = await gateway.start();
  try {
    const start = performance.now();
    const response = await fetch(endpoint + "?hh_conversation_id=paced-http", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true, tools: [], input: "Write long answer" }),
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    const elapsed = performance.now() - start;
    const frames = body.split("\n\n").filter(x => x.startsWith("event: "));
    const types = frames.map(x => x.match(/^event: ([^\n]+)/)[1]);
    assert.equal(types[0], "response.created");
    assert.equal(types.at(-1), "response.completed");
    assert.equal(types.filter(x => x === "response.completed").length, 1);
    const deltas = frames.filter(x => x.startsWith("event: response.output_text.delta"))
      .map(x => JSON.parse(x.match(/^data: (.+)$/m)[1]).delta);
    assert.ok(deltas.length > 20);
    assert.equal(deltas.join(""), answer);
    assert.ok(elapsed >= (deltas.length - 1) * 12 * 0.65,
      `producer finishes immediately but consumer stream should be paced (${elapsed}ms)`);
  } finally { await gateway.stop(); }
});

test("owned-style fast replay preserves Unicode exactly and keeps completion last", async () => {
  const key = "v".repeat(43);
  const answer = ("Dòng 1: tiếng Việt ✅ 👨‍💻\nDòng 2: **Markdown** và `code`.\n").repeat(95) + "HẾT.";
  const cos = { async complete() {
    return { kind: "final", text: answer,
      usage: { input_tokens: 3, output_tokens: 111, total_tokens: 114 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    bufferFinalText: true, deltaCharacters: 80, deltaIntervalMs: 12,
    conversationStore: { async lock() { return () => {}; },
      async getState() { return { active: null, segments: [], pendingSummary: null }; } } });
  const { endpoint } = await gateway.start();
  try {
    const response = await fetch(endpoint + "?hh_conversation_id=fast-replay", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: COS_NATIVE_MODEL, input: "Unicode verification", stream: true, tools: [] }),
    });
    assert.equal(response.status, 200);
    const frames = (await response.text()).split("\n\n").filter(f => f.startsWith("event: "));
    const types = frames.map(f => f.match(/^event: ([^\n]+)/)[1]);
    const deltas = frames.filter(f => f.startsWith("event: response.output_text.delta"))
      .map(f => JSON.parse(f.match(/^data: (.+)$/m)[1]).delta);
    assert.ok(deltas.length > 35);
    assert.ok(deltas.every(chunk => [...chunk].length <= 80));
    assert.equal(deltas.join(""), answer);
    assert.equal(types.at(-1), "response.completed");
    assert.equal(types.filter(type => type === "response.completed").length, 1);
  } finally { await gateway.stop(); }
});

test("COS completion while waiting for MCP function_call_output streams all final text on the next HTTP response", async () => {
  const key = "g".repeat(43);
  const finalText = "Complete answer after tool use. " + "Final paragraph. ".repeat(24) + "THE END.";
  let token, finishCos, cosFinished;
  let unlocks = 0;
  const mayFinish = new Promise(resolve => { finishCos = resolve; });
  const finished = new Promise(resolve => { cosFinished = resolve; });
  const store = {
    async lock() { return () => { unlocks++; }; },
    async getState() { return { active: null, segments: [], pendingSummary: null }; },
    async set() {},
  };
  const cos = { async complete(body, _signal, opts) {
    token = body.instructions.match(/turn_token=(hhcos_[A-Za-z0-9_-]+)/)?.[1];
    opts.onText({ messageId: "before", text: "Opening file", final: false });
    await mayFinish;
    opts.onText({ messageId: "after", text: finalText.slice(0, 120), final: false });
    opts.onText({ messageId: "after", text: finalText, final: true });
    cosFinished();
    return { kind: "final", text: finalText,
      usage: { input_tokens: 4, output_tokens: 100, total_tokens: 104 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true, conversationStore: store });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const route = endpoint + "?hh_conversation_id=gap-harness-id";
  const request = { model: COS_NATIVE_MODEL, stream: true, input: "Read README.md",
    tools: [{ type: "function", name: "read" }] };
  try {
    const response = await fetch(route, { method: "POST", headers, body: JSON.stringify(request) });
    assert.equal(response.status, 200);
    for (let i = 0; i < 40 && !token; i++) await new Promise(r => setTimeout(r, 2));
    assert.ok(token);
    const mcpCall = fetch(new URL("/_hh/mcp/call", endpoint), { method: "POST", headers,
      body: JSON.stringify({ turn_token: token, tool_name: "read", arguments: { filePath: "README.md" } }) });
    const first = await response.text();
    const toolDone = first.split("\n\n").find(f => f.startsWith("event: response.output_item.done") &&
      f.includes('"type":"function_call"'));
    assert.ok(toolDone);
    const callId = JSON.parse(toolDone.match(/^data: (.+)$/m)[1]).item.call_id;
    assert.match(first, /response.completed/);
    finishCos(); // The model finishes while the tool is still awaiting Session V2's result.
    await finished;
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(unlocks, 0, "the conversation stays locked until queued final SSE flushes");
    const second = await fetch(route, { method: "POST", headers,
      body: JSON.stringify({ ...request,
        input: [{ type: "function_call_output", call_id: callId, output: "# README content" }] }) });
    assert.equal(second.status, 200);
    assert.equal((await mcpCall).status, 200);
    const secondText = await second.text();
    const events = secondText.split("\n\n").filter(x => x.startsWith("event: "));
    assert.equal(events[0].match(/^event: ([^\n]+)/)[1], "response.created");
    assert.equal(events.at(-1).match(/^event: ([^\n]+)/)[1], "response.completed");
    const recovered = events.filter(f => f.startsWith("event: response.output_text.delta"))
      .map(f => JSON.parse(f.match(/^data: (.+)$/m)[1]).delta).join("");
    assert.equal(recovered, finalText);
    assert.equal(unlocks, 1);
  } finally { finishCos(); await gateway.stop(); }
});

test("real HTTP MCP retry rejoins a tool after the first client disconnects", async () => {
  const key = "r".repeat(43);
  let token, finishModel;
  const continuing = new Promise(resolve => { finishModel = resolve; });
  const cos = { async complete(body) {
    token = body.instructions.match(/turn_token=(hhcos_[A-Za-z0-9_-]+)/)?.[1];
    await continuing;
    return { kind: "final", text: "Session V2 result received",
      usage: { input_tokens: 2, output_tokens: 9, total_tokens: 11 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    conversationStore: { async lock() { return () => {}; },
      async getState() { return { active: null, segments: [], pendingSummary: null }; },
      async set() {} } });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const route = endpoint + "?hh_conversation_id=disconnected-mcp";
  const body = { model: COS_NATIVE_MODEL, stream: true, input: "Run Shell",
    tools: [{ type: "function", name: "Shell" }] };
  const disconnected = new AbortController();
  try {
    const initial = await fetch(route, { method: "POST", headers, body: JSON.stringify(body) });
    for (let tries = 0; tries < 100 && !token; tries++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(token);
    const tool = { turn_token: token, tool_name: "Shell", arguments: {
      command: "python scripts/count.py", description: "Read the source lines",
    } };
    const mcpUrl = new URL("/_hh/mcp/call", endpoint);
    const original = fetch(mcpUrl, { method: "POST", headers, signal: disconnected.signal,
      body: JSON.stringify(tool) });
    const firstRound = await initial.text();
    const items = firstRound.split("\n\n").filter(x =>
      x.startsWith("event: response.output_item.done") && x.includes('"name":"Shell"'));
    assert.equal(items.length, 1, "exactly one Shell invocation was scheduled");
    const callId = JSON.parse(items[0].match(/^data: (.+)$/m)[1]).item.call_id;
    disconnected.abort();
    await assert.rejects(original, /abort/i);
    const retry = fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(tool) });
    finishModel();
    const next = await fetch(route, { method: "POST", headers,
      body: JSON.stringify({ ...body,
        input: [{ type: "function_call_output", call_id: callId, output: "170628 SLOC" }] }) });
    assert.equal(next.status, 200);
    assert.match(await next.text(), /Session V2 result received/);
    const result = await retry;
    assert.equal(result.status, 200);
    assert.match(JSON.stringify(await result.json()), /170628 SLOC/);
  } finally {
    finishModel();
    await gateway.stop();
  }
});

test("completed browser commentary is one delta before MCP, and final is one new delta after tool result", async () => {
  const key = "z".repeat(43);
  const commentary = "Mình sẽ đọc file qua MCP.";
  const final = "Đã đọc xong file ✅";
  const full = commentary + "\n\n" + final;
  let turnToken, finishModel;
  const allowFinish = new Promise(resolve => { finishModel = resolve; });
  const cos = { async complete(body, _signal, opts) {
    turnToken = body.instructions.match(/turn_token=(hhcos_[A-Za-z0-9_-]+)/)?.[1];
    opts.onText({ messageId: "answer-from-control", text: commentary, settled: true });
    await allowFinish;
    opts.onText({ messageId: "answer-from-control", text: full, settled: true, final: true });
    return { kind: "final", text: full,
      usage: { input_tokens: 5, output_tokens: 20, total_tokens: 25 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    bufferFinalText: false, deltaIntervalMs: 0,
    conversationStore: { async lock() { return () => {}; },
      async getState() { return { active: null, segments: [], pendingSummary: null }; },
      async set() {} } });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const route = endpoint + "?hh_conversation_id=tool-boundary-chunks";
  const payload = { model: COS_NATIVE_MODEL, stream: true, input: "Read README",
    tools: [{ type: "function", name: "read" }] };
  const collect = async response => {
    const frames = (await response.text()).split("\n\n").filter(f => f.startsWith("event: "));
    return { frames, deltas: frames.filter(f => f.startsWith("event: response.output_text.delta"))
      .map(f => JSON.parse(f.match(/^data: (.+)$/m)[1]).delta) };
  };
  try {
    const first = await fetch(route, { method: "POST", headers, body: JSON.stringify(payload) });
    assert.equal(first.status, 200);
    for (let i = 0; i < 60 && !turnToken; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(turnToken);
    const mcp = fetch(new URL("/_hh/mcp/call", endpoint), { method: "POST", headers,
      body: JSON.stringify({ turn_token: turnToken, tool_name: "read", arguments: { path: "README.md" } }) });
    const firstRound = await collect(first);
    assert.deepEqual(firstRound.deltas, [commentary]);
    assert.equal(firstRound.frames.at(-1).match(/^event: ([^\n]+)/)[1], "response.completed");
    const call = firstRound.frames.find(f => f.startsWith("event: response.output_item.done") &&
      f.includes('"type":"function_call"'));
    const callId = JSON.parse(call.match(/^data: (.+)$/m)[1]).item.call_id;
    // ChatGPT may finish its browser turn while Session V2 is still running the
    // tool; the final delta belongs only to the next authenticated HTTP round.
    finishModel();
    await new Promise(resolve => setTimeout(resolve, 10));
    const second = await fetch(route, { method: "POST", headers,
      body: JSON.stringify({ ...payload, input: [
        { type: "function_call_output", call_id: callId, output: "# README" }] }) });
    const secondRound = await collect(second);
    assert.equal((await mcp).status, 200);
    assert.deepEqual(secondRound.deltas, ["\n\n" + final],
      "the final SSE delta must contain only the new content, never replay commentary");
    assert.equal(secondRound.frames.at(-1).match(/^event: ([^\n]+)/)[1], "response.completed");
  } finally { finishModel(); await gateway.stop(); }
});

test("COS-native emits a terminal SSE failure instead of dropping the socket on COS errors", async () => {
  const key = "e".repeat(43);
  const cos = { async complete() { throw new Error("COS delivery was not confirmed"); } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    conversationStore: { async lock() { return () => {}; },
      async getState() { return { active: null, segments: [], pendingSummary: null }; } } });
  const { endpoint } = await gateway.start();
  try {
    const res = await fetch(endpoint, { method: "POST", headers: {
      Authorization: `Bearer ${key}`, "Content-Type": "application/json",
    }, body: JSON.stringify({ model: COS_NATIVE_MODEL, input: "test", stream: true, tools: [],
      hh_conversation_id: "fail-hh-id" }) });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event: response.failed/);
    assert.match(body, /COS delivery was not confirmed/);
    assert.doesNotMatch(body, /event: response.completed/);
  } finally { await gateway.stop(); }
});

test("COS-native endpoint forwards only the latest user prompt and reuses the linked chat across requests", async () => {
  const key = "c".repeat(43);
  const hh_conversation_id = "harness-conversation-123";
  const firstSid = "2026-10-20-chatold";
  const nextSid = "2026-10-20-chatnew";
  const log = [];
  const state = { active: null, segments: [], pendingSummary: null };
  const store = {
    async lock(id) { assert.equal(id, hh_conversation_id); return () => {}; },
    async getState() { return { ...state }; },
    async set(_id, sid) {
      if (state.active && state.active !== sid) throw new Error("wrong linked chat");
      state.active = sid;
      if (!state.segments.includes(sid)) state.segments.push(sid);
      state.pendingSummary = null;
    },
    async compacted(_id, sid, summary) {
      assert.equal(state.active, sid);
      state.active = null;
      state.pendingSummary = summary;
    },
  };
  const cos = { async complete(body, _signal, opts) {
    log.push({ body, ...opts });
    if (opts.compaction) {
      assert.equal(opts.sessionId, firstSid);
      assert.equal(opts.summary, null);
      assert.equal(opts.onDelivered, undefined);
      // Compaction: ChatGPT summarizes its OWN context; no Harness history.
      return { kind: "final", text: "The project uses Session V2.", usage: {
        input_tokens: 12, output_tokens: 6, total_tokens: 18 } };
    }
    if (opts.sessionId === undefined) await opts.onDelivered?.(state.segments.length ? nextSid : firstSid);
    return { kind: "final", text: "Done", usage: {
      input_tokens: 4, output_tokens: 4, total_tokens: 8 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true, conversationStore: store });
  const { endpoint } = await gateway.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const mk = (user, extra = {}) => ({ model: COS_NATIVE_MODEL, stream: true, hh_conversation_id,
    input: [{ role: "user", content: "OLD HARNESS USER HISTORY" },
      { role: "assistant", content: "OLD HARNESS ASSISTANT HISTORY" },
      { role: "user", content: user }], tools: [], ...extra });
  async function send(body) {
    const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /response.completed/);
  }
  try {
    await send(mk("First user request"));
    await send(mk("Second user request"));
    await send({ ...mk("Summarize yourself, preserving decisions"), hh_compaction: true });
    await send(mk("Third user request after compaction"));
    await send(mk("Fourth user request"));
    assert.deepEqual(log.map(x => x.sessionId), [undefined, firstSid, firstSid, undefined, nextSid]);
    assert.equal(log[0].body.input.at(-1).content, "First user request");
    assert.equal(log[2].compaction, true);
    assert.equal(log[3].summary, "The project uses Session V2.");
    assert.equal(state.active, nextSid);
    assert.deepEqual(state.segments, [firstSid, nextSid]);
    for (const entry of log) {
      assert.equal(entry.body.input[0].content, "OLD HARNESS USER HISTORY");
    }
  } finally { await gateway.stop(); }
});

test("Original Session V2 compaction is recognized via DSL endpoint without custom C++ request flags", async () => {
  const key = "d".repeat(43);
  const id = "test-harness-compact";
  const route = `?hh_conversation_id=${id}`;
  const active = "2026-10-20-compact-prev";
  const next = "2026-10-20-compact-next";
  const prompt = "Summarize this conversation into a compact checkpoint.";
  const state = { active, segments: [active], pendingSummary: null };
  const sent = [];
  const store = {
    async lock(actual) { assert.equal(actual, id); return () => {}; },
    async getState() { return { ...state }; },
    async set(_, session) { state.active = session; state.segments.push(session); state.pendingSummary = null; },
    async compacted(_, session, summary) { assert.equal(session, active); state.active = null; state.pendingSummary = summary; },
  };
  const cos = { async complete(body, _signal, options) {
    sent.push(options);
    if (options.compaction) {
      assert.equal(options.sessionId, active);
      assert.equal(options.compactionPrompt, prompt);
      assert.equal(options.onDelivered, undefined);
      return { kind: "final", text: "Checkpoint: task progress", usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 } };
    }
    assert.equal(options.summary, "Checkpoint: task progress");
    await options.onDelivered?.(next);
    return { kind: "final", text: "Continued", usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 } };
  } };
  const gateway = createCosGateway({ port: 0, key, cos, nativeMcp: true,
    conversationStore: store, compactionPrompt: prompt });
  const { endpoint } = await gateway.start();
  const destination = new URL(endpoint);
  destination.pathname = "/v1/responses";
  destination.search = route;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const post = async body => {
    const res = await fetch(destination, { method: "POST", headers,
      body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true, ...body }) });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /response.completed/);
  };
  try {
    // A real Session V2 compaction may exceed the former 2 MiB local body
    // limit. It must still forward just the prompt to the ChatGPT session.
    await post({ input: [{ role: "user", content: `${"OLD transcript with tool results. ".repeat(72000)}\n\n${prompt}` }] });
    await post({ input: [{ role: "user", content: "next request" }], instructions: "tool rules",
      tools: [{ type: "function", name: "LoadTool" }] });
    assert.deepEqual(sent.map(x => x.compaction), [true, false]);
    assert.deepEqual(state.segments, [active, next]);
    assert.equal(state.active, next);
  } finally { await gateway.stop(); }
});

test("Provider rejects follow-up tool outputs from the wrong Harness conversation route", async () => {
  const key = "v".repeat(43);
  const gateway = createCosGateway({ port: 0, key, nativeMcp: true,
    cos: { async complete() { throw Error("not needed"); } } });
  const { endpoint } = await gateway.start();
  const location = new URL(endpoint);
  location.pathname = "/v1/responses";
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  try {
    const response = await fetch(location, { method: "POST", headers,
      body: JSON.stringify({ model: COS_NATIVE_MODEL, stream: true, input: "hello" }) });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /requires trusted hh_conversation_id/);
  } finally { await gateway.stop(); }
});

test("COS transport never replays Harness history; compaction forwards only its instruction", async () => {
  const oldSid = "2026-10-20-keepcontext";
  const newSid = "2026-10-20-aftercompact";
  const eventsBySession = new Map();
  const receipts = new Map();
  const sends = [];
  let seq = 0;
  const cos = {
    async transportStatus() { return { deliveryReady: true }; },
    async sendInput(args) {
      const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
      const session = args.sessionId ?? newSid;
      const events = eventsBySession.get(session) ?? [];
      eventsBySession.set(session, events);
      sends.push({ session, text: args.text });
      events.push(
        { kind: "user_message", turnId: `user-${seq}`, message: { text: args.text } },
        { kind: "turn_start", turnId: `assistant-${seq}` },
        { kind: "assistant_message", turnId: `assistant-${seq}`, messageId: `message-${seq}`,
          final: true, message: { text: "MODEL ANSWER" } },
        { kind: "turn_end", turnId: `assistant-${seq}` },
      );
      receipts.set(id, session);
      return { input: { id } };
    },
    async inputs() { return { inputs: [...receipts.entries()].map(([id, session]) => ({
      id, state: "sent", delivery: "sent", deliveredSessionId: session,
    })) }; },
    async sessionEvents(sid, { from, limit }) {
      const events = eventsBySession.get(sid) ?? [];
      return { events: events.slice(from, from + limit), total: events.length };
    },
  };
  // First request is pinned to the existing ChatGPT thread; the latter starts
  // a fresh chat seeded with the checkpoint from the old one.
  const provider = new CosResponses({ cos, pollMs: 0, sleep: async () => {} });
  const input = [{ role: "user", content: "PRIVATE OLD HISTORY MUST NOT BE REPLAYED" },
    { role: "assistant", content: "PRIVATE OLD ASSISTANT MESSAGE MUST NOT BE REPLAYED" },
    { role: "user", content: "NEW USER QUESTION" }];
  await provider.complete({ input }, null, { nativeMcp: true, sessionId: oldSid });
  assert.match(sends[0].text, /NEW USER QUESTION/);
  assert.doesNotMatch(sends[0].text, /PRIVATE OLD HISTORY/);
  assert.doesNotMatch(sends[0].text, /PRIVATE OLD ASSISTANT/);
  const instruction = "SUMMARIZE EXISTING CHAT, NOT HARNESS HISTORY";
  await provider.complete({ input: [{ role: "user", content: "OLD TRANSCRIPT" },
    { role: "user", content: instruction }] }, null, { nativeMcp: true, sessionId: oldSid,
    compaction: true, compactionPrompt: instruction });
  assert.equal(sends[1].text, instruction);
  await provider.complete({ input }, null, { nativeMcp: true,
    summary: "Summary of prior conversation decisions" });
  assert.equal(sends[2].session, newSid);
  assert.match(sends[2].text, /Summary of prior conversation decisions/);
  assert.match(sends[2].text, /NEW USER QUESTION/);
  assert.doesNotMatch(sends[2].text, /PRIVATE OLD HISTORY/);
  const checkpoint = "Summary of prior conversation decisions";
  await provider.complete({ input: [{ role: "user", content: checkpoint }] }, null,
    { nativeMcp: true, summary: checkpoint });
  assert.equal(sends[3].text.split(checkpoint).length - 1, 1,
    "Summary must be seeded once, not duplicated in a mid-turn compaction");
});
