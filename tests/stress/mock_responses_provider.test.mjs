import assert from "node:assert/strict";
import test from "node:test";
import { chooseTool, lastCompletedSequence, MOCK_MODEL,
  startMockResponsesProvider } from "./mock_responses_provider.mjs";

const call = n => "call_hhmock_" + String(n).padStart(8, "0");
const readSse = async (endpoint, input, tools) => {
  const response = await fetch(endpoint, { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MOCK_MODEL, stream: true, input,
      tools: tools.map(name => ({ type: "function", name })) }) });
  assert.equal(response.status, 200);
  const events = (await response.text()).split("\n\n").filter(part => part.startsWith("event: "))
    .map(part => JSON.parse(part.split("\n").find(line => line.startsWith("data: ")).slice(6)));
  assert.equal(events.at(-1)?.type, "response.completed");
  assert.deepEqual(events.map(x => x.sequence_number),
    Array.from({ length: events.length }, (_, i) => i + 1));
  return { events, response: events.at(-1).response };
};

test("mock cycles real Responses SSE with short and long streams", async t => {
  const server = await startMockResponsesProvider({ port: 0, delayMs: 0,
    longChars: 2100, chunkChars: 17, maxTools: 3 });
  t.after(() => server.close());
  const input = [{ role: "user", content: "stress" }];
  const first = await readSse(server.url, input, ["LoadTool"]);
  assert.equal(first.response.output[0].phase, "commentary");
  assert.equal(first.response.output[1].name, "LoadTool");
  assert.equal(first.response.output[1].call_id, call(1));
  assert.equal(first.response.output[0].content[0].text.length, 75);
  assert.ok(first.events.some(x => x.type === "response.output_text.delta"));
  input.push(...first.response.output, { type: "function_call_output",
    call_id: call(1), output: '{"ok":true}' });

  const second = await readSse(server.url, input, ["read", "glob", "grep", "edit_file", "Shell"]);
  assert.equal(second.response.output[1].name, "glob");
  assert.equal(second.response.output[0].content[0].text.length, 2100);
  assert.ok(second.events.filter(x => x.type === "response.output_text.delta").length > 100);
  assert.equal(second.response.output[1].arguments, '{"pattern":"*.md","path":"."}');
  input.push(...second.response.output, { type: "function_call_output",
    call_id: call(2), output: '{"ok":true}' });

  const third = await readSse(server.url, input, ["read", "glob", "grep", "edit_file", "Shell"]);
  assert.equal(third.response.output[1].name, "grep");
  input.push(...third.response.output, { type: "function_call_output",
    call_id: call(3), output: '{"ok":true}' });

  const final = await readSse(server.url, input, ["read", "glob", "grep", "edit_file", "Shell"]);
  assert.equal(final.response.output.length, 1);
  assert.equal(final.response.output[0].phase, "final_answer");
  assert.deepEqual(server.stats(), { requests: 4, toolCalls: 3, shortStreams: 2, longStreams: 2 });
});

test("mock never emits edit_file; write requires opt-in", () => {
  const names = new Set(["edit_file", "write", "read"]);
  for (let n = 1; n <= 1000; n++) {
    const plan = chooseTool(n, names, false);
    assert.equal(plan.name, "read");
  }
  const write = chooseTool(2, new Set(["write", "edit_file"]), true);
  assert.equal(write.name, "write");
  assert.match(write.arguments.filePath, /^\.hh_mock_stress_probe_\d+\.txt$/);
  assert.ok(!write.arguments.filePath.includes(".."));
});

test("turn index comes from input, not a global counter", () => {
  assert.equal(lastCompletedSequence([]), 0);
  assert.equal(lastCompletedSequence([
    { type: "function_call", call_id: call(70) },
    { type: "function_call_output", call_id: "another_vendor_99" },
    { type: "function_call_output", call_id: call(2) },
    { type: "function_call_output", call_id: call(14) },
  ]), 14);
});

test("rejects non-stream request and exposes health", async t => {
  const server = await startMockResponsesProvider({ port: 0 });
  t.after(() => server.close());
  const response = await fetch(server.url, { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MOCK_MODEL, stream: false, input: [] }) });
  assert.equal(response.status, 400);
  const health = await fetch(new URL("/health", server.url)).then(x => x.json());
  assert.equal(health.ok, true);
  assert.equal(health.toolCalls, 0);
});
