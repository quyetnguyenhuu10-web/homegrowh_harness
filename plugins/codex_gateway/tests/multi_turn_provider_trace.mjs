// Opt-in live provider diagnostic and deterministic mock of the SAME HTTP path.
// No production gateway/Session changes: test owns an ephemeral localhost port.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { open, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CODEX } from "../dist/backend/plugin.public.mjs";
import { createGateway } from "../dist/backend/plugin.public.mjs";
import { readLocalApiKey } from "../dist/backend/plugin.public.mjs";

const TEST_KEY = "test-key-0123456789abcdef0123456789abcdef";
const INSTRUCTIONS = "Follow the two-turn arithmetic task. Use the supplied function when requested. Preserve prior turns.";
const TOOL = {
  type: "function", name: "sum_numbers", description: "Returns the sum of two integers",
  strict: true, parameters: { type: "object", additionalProperties: false,
    properties: { a: { type: "integer" }, b: { type: "integer" } },
    required: ["a", "b"] },
};

function mockedProviderResponse(index) {
  const outputs = [
    [
      { type: "reasoning", id: "rs_mock_1", encrypted_content: "MOCK_ENCRYPTED_REASONING_1",
        summary: [] },
      { type: "function_call", id: "fc_mock_1", call_id: "call_trace_sum", name: "sum_numbers",
        arguments: '{"a":137,"b":248}', status: "completed" },
    ],
    [
      { type: "reasoning", id: "rs_mock_2", encrypted_content: "MOCK_ENCRYPTED_REASONING_2",
        summary: [] },
      { type: "message", id: "msg_mock_2", role: "assistant", phase: "final",
        content: [{ type: "output_text", text: "385" }], status: "completed" },
    ],
    [
      { type: "reasoning", id: "rs_mock_3", encrypted_content: "MOCK_ENCRYPTED_REASONING_3",
        summary: [] },
      { type: "message", id: "msg_mock_3", role: "assistant", phase: "final",
        content: [{ type: "output_text", text: "397" }], status: "completed" },
    ],
  ];
  if (index < 1 || index > outputs.length) throw new Error("Mock received an unexpected upstream request");
  const output = outputs[index - 1];
  const events = output.map((item, output_index) =>
    ({ type: "response.output_item.done", output_index, item }));
  events.push({ type: "response.completed", response: {
    id: `resp_mock_${index}`, status: "completed", output,
  } });
  const text = events.map(event =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function outputFromSse(response, stage) {
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${stage}: gateway HTTP ${response.status}: ${body.slice(0, 4000)}`);
  }
  if (!response.body) throw new Error(`${stage}: provider returned no SSE body`);
  const decoder = new TextDecoder();
  const itemMap = new Map();
  let completed = null;
  let terminalError = null;
  let buffer = "";
  let bytes = 0;
  const frame = block => {
    const json = block.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart()).join("\n");
    if (!json || json === "[DONE]") return;
    const event = JSON.parse(json);
    if (event.type === "response.output_item.done" && Number.isSafeInteger(event.output_index))
      itemMap.set(event.output_index, event.item);
    if (event.type === "response.completed") completed = event.response;
    if (["response.failed", "response.incomplete", "error"].includes(event.type))
      terminalError = event;
  };
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 16 * 1024 * 1024) throw new Error(`${stage}: SSE exceeded 16 MiB`);
    buffer += decoder.decode(chunk, { stream: true });
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      frame(buffer.slice(0, match.index));
      buffer = buffer.slice(match.index + match[0].length);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) frame(buffer);
  if (terminalError) throw new Error(`${stage}: provider terminal error: ${JSON.stringify(terminalError)}`);
  if (!completed || completed.status !== "completed")
    throw new Error(`${stage}: missing response.completed or incomplete response`);
  // Prefer output_item.done where the backend returns encrypted reasoning only
  // in event items; fall back to response.completed's consolidated output.
  const consolidated = Array.isArray(completed.output) ? completed.output : [];
  const indices = new Set([...consolidated.keys(), ...itemMap.keys()]);
  const output = [...indices].sort((a, b) => a - b).map(index =>
    itemMap.get(index) ?? consolidated[index]);
  if (!output.length || output.some(item => !item || typeof item !== "object"))
    throw new Error(`${stage}: no replayable provider output items`);
  return { output, responseId: completed.id, status: completed.status };
}

function renderedText(output) {
  return output.filter(item => item.role === "assistant" && Array.isArray(item.content))
    .flatMap(item => item.content.map(part => part?.text ?? ""))
    .join("");
}

/**
 * Runs 2 user turns + 1 tool-result continuation through real createGateway().
 * An injected fetch captures the EXACT provider-bound JSON body and redacted
 * headers before the upstream call. live=true uses the user's selected OAuth
 * account and real network; live=false is deterministic and needs no secrets.
 */
export async function runMultiTurnTrace({
  live = false, model = "codex/gpt-5.6-sol", effort = "low", out,
  emit = console.log,
} = {}) {
  if (!["low", "medium", "high", "xhigh"].includes(effort))
    throw new TypeError("effort must be low, medium, high or xhigh");
  const conversationId = `trace_${randomUUID()}`;
  const tracePath = resolve(out ?? `${tmpdir()}/hh-codex-provider-${conversationId}.jsonl`);
  await mkdir(dirname(tracePath), { recursive: true });
  const logFile = await open(tracePath, "wx", 0o600);
  let gateway;
  const sent = [];
  let stage = "initial";
  try {
    emit(JSON.stringify({ trace_path: tracePath, mode: live ? "live" : "mock", model, effort,
      note: "Full provider-bound bodies and replayed outputs; OAuth credentials redacted" }));
    const apiKey = live ? readLocalApiKey() : TEST_KEY;
    if (!apiKey) throw new Error("No DPAPI local gateway key; connect Codex first");
    const fetchImpl = async (url, options) => {
      if (url !== CODEX.endpoint) return fetch(url, options); // OAuth refresh: never log its credentials
      const wire = {
        direction: "gateway_to_provider", step: sent.length + 1, stage,
        url, method: options.method,
        headers: Object.fromEntries(Object.entries(options.headers).map(([key, value]) =>
          [key, /^(authorization|chatgpt-account-id|cookie|set-cookie)$/i.test(key) ? "[REDACTED]" : value])),
        // Keep the exact JSON string passed to fetch, not a reconstructed DTO.
        raw_body: options.body,
      };
      sent.push(wire);
      await logFile.appendFile(JSON.stringify(wire) + "\n");
      emit(JSON.stringify(wire, null, 2));
      return live ? fetch(url, options) : mockedProviderResponse(sent.length);
    };
    const mockCredentials = {
      load: async () => null,
      status: () => ({ connected: true, activeAccountId: "mock-account" }),
      access: async () => ({ token: "mock-not-a-real-token", accountId: "mock-account" }),
    };
    gateway = createGateway({ apiKey, port: 0, fetchImpl, websocketMode: live ? "auto" : "off",
      ...(live ? {} : { credentialManager: mockCredentials }) });
    const { endpoint } = await gateway.start();
    const identityUrl = endpoint + "?hh_conversation_id=" + encodeURIComponent(conversationId);
    const history = [{ role: "user", content: [
      { type: "input_text", text: "Gọi hàm sum_numbers để tính 137 + 248, sau đó cho biết kết quả." },
    ] }];
    const send = async (label, toolChoice) => {
      stage = label;
      const request = {
        model, input: structuredClone(history), instructions: INSTRUCTIONS,
        tools: [TOOL], tool_choice: toolChoice,
        reasoning: { effort }, stream: true, store: false,
      };
      const response = await fetch(identityUrl, {
        method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json",
          Accept: "text/event-stream" },
        body: JSON.stringify(request),
      });
      const output = await outputFromSse(response, label);
      history.push(...structuredClone(output.output));
      const reply = { direction: "provider_to_gateway", stage: label,
        response_id: output.responseId, status: output.status, output: output.output };
      await logFile.appendFile(JSON.stringify(reply) + "\n");
      emit(JSON.stringify(reply, null, 2));
      return output;
    };

    // Provider Request 1: force an actual function call.
    const first = await send("turn_1_tool_call", { type: "function", name: "sum_numbers" });
    const calls = first.output.filter(item => item.type === "function_call");
    assert.equal(calls.length, 1, "Turn 1 must call exactly one sum_numbers function");
    const call = calls[0];
    assert.equal(call.name, "sum_numbers");
    const args = JSON.parse(call.arguments);
    assert.deepEqual(args, { a: 137, b: 248 });
    const sum = args.a + args.b;
    history.push({ type: "function_call_output", call_id: call.call_id,
      output: JSON.stringify({ result: sum }) });

    // Provider Request 2: same conversation, return tool result and preserve
    // provider-generated encrypted reasoning/function_call IDs verbatim.
    const second = await send("turn_1_tool_result", "none");
    assert.match(renderedText(second.output), /\b385\b/, "Tool loop response must use 385");

    // Provider Request 3: a *new* user turn, with full prior provider history.
    history.push({ role: "user", content: [
      { type: "input_text", text: "Bây giờ cộng thêm 12 vào kết quả vừa tính. Chỉ trả lời số cuối cùng." },
    ] });
    const third = await send("turn_2_follow_up", "none");
    assert.match(renderedText(third.output), /\b397\b/, "Follow-up must use retained context: 397");

    assert.equal(sent.length, 3, "Expected three distinct upstream provider requests");
    for (const wire of sent) {
      assert.equal(wire.headers["session-id"], conversationId);
      const body = JSON.parse(wire.raw_body);
      assert.equal(body.prompt_cache_key, conversationId);
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
    }
    for (const wire of sent.slice(1)) {
      const prior = JSON.parse(wire.raw_body).input;
      assert.ok(prior.some(item => item.type === "function_call" && item.call_id === call.call_id));
      assert.ok(prior.some(item => item.type === "function_call_output" && item.call_id === call.call_id));
      const original = first.output.find(item => item.type === "reasoning");
      if (original?.encrypted_content) assert.ok(prior.some(item => item.id === original.id
        && item.encrypted_content === original.encrypted_content));
    }
    const result = { ok: true, mode: live ? "live" : "mock", model, effort,
      conversation_id: conversationId, upstream_requests: sent.length,
      results: [sum, renderedText(second.output), renderedText(third.output)],
      reasoning_items: [first, second, third].map(reply =>
        reply.output.filter(item => item.type === "reasoning").length),
      trace_path: tracePath };
    emit(JSON.stringify(result, null, 2));
    return { ...result, requests: sent };
  } finally {
    try { if (gateway) await gateway.stop(); }
    finally { await logFile.close(); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  if (live && args.includes("--mock")) throw new Error("Specify only one of --live or --mock");
  const option = name => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (!args[index + 1] || args[index + 1].startsWith("--"))
      throw new Error(`Missing value after ${name}`);
    return args[index + 1];
  };
  runMultiTurnTrace({ live, model: option("--model"), effort: option("--effort") ?? "low",
    out: option("--out") })
    .catch(error => { console.error("TRACE FAILED:", error.message); process.exitCode = 1; });
}
