import test from "node:test";
import assert from "node:assert/strict";
import { MODEL_IDS, toAntigravityRequest, createResponseTranslator } from "../src/translate.mjs";

const base = {
  model: "antigravity/gemini-3.8-flash",
  input: [{ role: "user", content: [{ type: "input_text", text: "Hi" }] }],
  stream: true,
};
const context = { projectId: "project-abc", model: base.model, sessionId: "conversation-42" };

function translate(input = base, overrides = {}) {
  return toAntigravityRequest(input, { ...context, ...overrides });
}

function assertHHError(error, operation, type = "validation_error") {
  assert.equal(error.source, "antigravity");
  assert.equal(error.operation, operation);
  assert.equal(error.type, type);
  assert.equal(typeof error.message, "string");
  assert.ok(error.message.length > 0);
  assert.ok(Array.isArray(error.data));
  assert.deepEqual(error.causes, []);
  return true;
}

test("builds CloudCode envelope with stable conversation identity", () => {
  const first = translate();
  const second = translate();
  const different = translate(base, { sessionId: "other-conversation" });
  assert.equal(first.model, MODEL_IDS["gemini-3.8-flash"]);
  assert.equal(first.project, "project-abc");
  assert.equal(first.userAgent, "antigravity");
  assert.match(first.requestId, /^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/1$/);
  assert.equal(first.requestId.split("/")[1], second.requestId.split("/")[1]);
  assert.equal(first.requestId.split("/")[3], second.requestId.split("/")[3]);
  assert.notEqual(first.request.sessionId, different.request.sessionId);
  assert.equal(first.request.sessionId, second.request.sessionId);
  assert.equal(first.request.contents[0].parts[0].text, "Hi");
  assert.equal(first.requestType, undefined);
});

test("maps all registry models and reasoning effort on tiered aliases", () => {
  for (const [model, upstream] of Object.entries(MODEL_IDS)) {
    if (model === "gemini-3.1-flash-image") continue;
    assert.equal(translate(base, { model: "antigravity/" + model }).model, upstream);
  }
  assert.equal(translate({ ...base, reasoning: { effort: "high" } },
    { model: "gemini-3.8-flash" }).model, MODEL_IDS["gemini-3.8-flash-high"]);
  assert.equal(translate({ ...base, reasoning: { effort: "low" } },
    { model: "claude-sonnet-5-5" }).model, MODEL_IDS["claude-sonnet-5-5-low"]);
});

test("preserves ordered multimodal and assistant history plus instructions", () => {
  const sent = translate({
    ...base, instructions: "You are useful",
    input: [
      { role: "system", content: "High priority" },
      { role: "developer", content: [{ type: "input_text", text: "Be precise" }] },
      { role: "user", content: [
        { type: "input_text", text: "What is this?" },
        { type: "input_image", image_url: "data:image/png;base64,AQIDBA==" },
      ] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "A diagram" }] },
      { role: "user", content: "Thanks" },
    ],
  });
  assert.deepEqual(sent.request.systemInstruction.parts, [{
    text: "You are useful\n\nHigh priority\n\nBe precise",
  }]);
  assert.deepEqual(sent.request.contents, [
    { role: "user", parts: [{ text: "What is this?" }, { inlineData: { mimeType: "image/png", data: "AQIDBA==" } }] },
    { role: "model", parts: [{ text: "A diagram" }] },
    { role: "user", parts: [{ text: "Thanks" }] },
  ]);
});

test("keeps tool names, args, call IDs, signatures and tool result matching", () => {
  const source = {
    ...base,
    tools: [{
      type: "function", name: "TerminalRun", description: "Run commands",
      parameters: {
        type: "object", properties: {
          command: { type: "string", description: "Command", default: "ls", pattern: "^." },
          count: { type: "integer", minimum: 0 },
        },
        required: ["command"], additionalProperties: false,
      },
    }],
    input: [
      { role: "user", content: "run" },
      { type: "function_call", id: "fc_one", call_id: "call-1",
        name: "TerminalRun", arguments: "{\"command\":\"pwd\"}", thought_signature: "opaque-signature" },
      { type: "function_call_output", call_id: "call-1", output: "{\"ok\":true}" },
    ],
  };
  const before = structuredClone(source);
  const wire = translate(source).request;
  assert.deepEqual(wire.tools, [{ functionDeclarations: [{
    name: "TerminalRun", description: "Run commands",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Command" },
        count: { type: "integer", minimum: 0 } },
      required: ["command"],
    },
  }] }]);
  assert.deepEqual(wire.toolConfig, { functionCallingConfig: { mode: "VALIDATED" } });
  assert.deepEqual(wire.contents[1].parts[0], {
    functionCall: { id: "call-1", name: "TerminalRun", args: { command: "pwd" } },
    thoughtSignature: "opaque-signature",
  });
  assert.deepEqual(wire.contents[2].parts[0], {
    functionResponse: { id: "call-1", name: "TerminalRun", response: { result: { ok: true } } },
  });
  assert.deepEqual(source, before);
});

test("handles duplicate historical call IDs without mismatching tool results", () => {
  const wire = translate({ ...base, input: [
    { type: "function_call", call_id: "reused", name: "first", arguments: "{}" },
    { type: "function_call_output", call_id: "reused", output: "one" },
    { type: "function_call", call_id: "reused", name: "second", arguments: "{}" },
    { type: "function_call_output", call_id: "reused", output: "two" },
  ] }).request.contents;
  assert.equal(wire[0].parts[0].functionCall.id, "reused");
  assert.equal(wire[1].parts[0].functionResponse.id, "reused");
  assert.equal(wire[2].parts[0].functionCall.id, "reused-2");
  assert.equal(wire[3].parts[0].functionResponse.id, "reused-2");
  assert.equal(wire[3].parts[0].functionResponse.name, "second");
});

test("rejects unsupported input types, orphan output, schema composition and remote image", () => {
  const cases = [
    { ...base, input: [{ type: "reasoning", encrypted_content: "opaque" }] },
    { ...base, input: [{ type: "function_call_output", call_id: "orphan", output: "x" }] },
    { ...base, input: [{ role: "user", content: [{ type: "input_file", file_id: "file-1" }] }] },
    { ...base, input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/image.png" }] }] },
    { ...base, tools: [{ type: "web_search" }] },
    { ...base, tools: [{ type: "function", name: "bad/name", parameters: { type: "object" } }] },
    { ...base, tools: [{ type: "function", name: "read", parameters: {
      type: "object", properties: { x: { $ref: "#/$defs/X" } }, $defs: { X: { type: "string" } },
    } }] },
    { ...base, input: [{ type: "function_call", name: "run", call_id: "call",
      arguments: "not json" }] },
    { ...base, reasoning: { effort: "xhigh" } },
  ];
  for (const source of cases) {
    assert.throws(() => translate(source), error => assertHHError(error, "translate_request"));
  }
  assert.throws(() => translate(base, { model: "unknown" }),
    error => assertHHError(error, "translate_request"));
  assert.throws(() => translate(base, { model: "gemini-3.1-flash-image" }),
    error => assertHHError(error, "translate_request"));
});

test("streams text and completed function calls in observed order with correct usage", () => {
  const translator = createResponseTranslator();
  const emitted = [
    ...translator.onChunk({ response: { candidates: [{ content: { parts: [
      { text: "Hello" },
      { functionCall: { id: "call-123", name: "read", args: { path: "a.txt" } }, thoughtSignature: "sig" },
    ] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4, thoughtsTokenCount: 2 } } }),
    ...translator.onChunk({ candidates: [{ content: { parts: [{ text: " world" }] }, finishReason: "STOP" }] }),
    ...translator.finish(),
  ];
  assert.deepEqual(emitted.map(event => event.type), [
    "response.created", "response.output_text.delta", "response.output_text.delta",
    "response.output_item.done", "response.output_item.done", "response.completed",
  ]);
  assert.equal(emitted[1].delta + emitted[2].delta, "Hello world");
  assert.equal(emitted[3].item.type, "message");
  assert.equal(emitted[3].item.content[0].text, "Hello world");
  assert.deepEqual(emitted[4].item, {
    id: emitted[4].item.id, type: "function_call", status: "completed",
    call_id: "call-123", name: "read", arguments: '{"path":"a.txt"}',
    thought_signature: "sig",
  });
  assert.deepEqual(emitted[5].response.output, [emitted[3].item, emitted[4].item]);
  assert.deepEqual(emitted[5].response.usage, {
    input_tokens: 7, output_tokens: 6, total_tokens: 13,
    output_tokens_details: { reasoning_tokens: 2 },
  });
  assert.deepEqual(translator.finish(), []);
});

test("merges cumulative JSON-string and object argument updates without duplicating calls", () => {
  const t = createResponseTranslator();
  const events = [
    ...t.onChunk({ candidates: [{ content: { parts: [{
      functionCall: { id: "call-a", name: "search", partialArgs: '{"query":' },
    }] } }] }),
    ...t.onChunk({ candidates: [{ content: { parts: [{
      functionCall: { id: "call-a", name: "search", partialArgs: '{"query":"test"}' },
    }] } }] }),
    ...t.onChunk({ candidates: [{ content: { parts: [{
      functionCall: { id: "call-a", name: "search", args: { resultLimit: 3 } },
    }] } }] }),
  ];
  const done = [...events, ...t.finish()].find(event => event.type === "response.output_item.done");
  assert.equal(events.filter(event => event.type === "response.created").length, 1);
  assert.equal(done.item.call_id, "call-a");
  assert.deepEqual(JSON.parse(done.item.arguments), { query: "test", resultLimit: 3 });
});

test("rejects ambiguous function arg updates without losing the protocol error", () => {
  const t = createResponseTranslator();
  t.onChunk({ candidates: [{ content: { parts: [{
    functionCall: { id: "call-a", name: "search", partialArgs: '{"query":' },
  }] } }] });
  assert.throws(() => t.onChunk({ candidates: [{ content: { parts: [{
    functionCall: { id: "call-a", name: "search", args: { resultLimit: 3 } },
  }] } }] }), error => assertHHError(error, "stream_response", "protocol_error"));
});

test("merges object fragments for same call and preserves parallel calls", () => {
  const t = createResponseTranslator();
  const all = [
    ...t.onChunk({ candidates: [{ content: { parts: [
      { functionCall: { id: "call-a", name: "search", args: { query: "file" } } },
      { functionCall: { id: "call-b", name: "read", args: { path: "a.txt" } } },
    ] } }] }),
    ...t.onChunk({ candidates: [{ content: { parts: [
      { functionCall: { id: "call-a", name: "search", args: { limit: 4 } } },
    ] } }] }),
    ...t.finish(),
  ];
  const calls = all.filter(event => event.type === "response.output_item.done");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].item.call_id, "call-a");
  assert.equal(calls[1].item.call_id, "call-b");
  assert.deepEqual(JSON.parse(calls[0].item.arguments), { query: "file", limit: 4 });
});

test("rejects malformed Gemini chunks or blocked finishes as six-field HHError", () => {
  assert.throws(() => createResponseTranslator().finish(),
    error => assertHHError(error, "stream_response", "protocol_error"));
  assert.throws(() => createResponseTranslator().onChunk({ candidates: [
    { finishReason: "SAFETY" },
  ] }), error => assertHHError(error, "stream_response", "protocol_error"));
  assert.throws(() => createResponseTranslator().onChunk({ error: { code: 503, message: "quota" } }),
    error => assertHHError(error, "stream_response", "http_error"));
  assert.throws(() => createResponseTranslator().onChunk({ candidates: [{ content: {
    parts: [{ inlineData: { mimeType: "image/png", data: "AQID" } }],
  } }] }), error => assertHHError(error, "stream_response", "protocol_error"));
});
