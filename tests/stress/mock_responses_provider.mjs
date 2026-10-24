// Opt-in local OpenAI Responses SSE fixture. No network provider calls.
// Every request is stateless: its next tool follows the call_id in input history.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const MOCK_MODEL = "hh-mock-tool-stress";
const CALL_PREFIX = "call_hhmock_";
const TOOL_PLANS = [
  { name: "read", arguments: { filePath: "CONTRACT.md", offset: 1, limit: 18 } },
  { name: "glob", arguments: { pattern: "*.md", path: "." } },
  { name: "grep", arguments: { pattern: "Public API", path: "CONTRACT.md" } },
  { name: "Shell", arguments: { command: "echo HH_MOCK_STRESS", description: "Echo a fixed mock stress marker" } },
  { name: "read", arguments: { filePath: "AGENTS.md", offset: 1, limit: 20 } },
  { name: "glob", arguments: { pattern: "*.json", path: "configs" } },
  { name: "grep", arguments: { pattern: "Session", path: "CONTRACT.md" } },
  { name: "todowrite", arguments: { todos: [
    { content: "Exercise provider SSE and read-only tool loop", status: "in_progress", priority: "medium" },
  ] } },
  { name: "TerminalList", arguments: {} },
];
const WRITE_PLAN = sequence => ({
  name: "write",
  arguments: { filePath: `.hh_mock_stress_probe_${String(sequence).padStart(6, "0")}.txt`,
    content: `HH_MOCK_STRESS_PROBE=${sequence}\n` },
});

const text = (value) => typeof value === "string" ? value : "";
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const callId = sequence => `${CALL_PREFIX}${String(sequence).padStart(8, "0")}`;

export function lastCompletedSequence(input) {
  let latest = 0;
  for (const item of Array.isArray(input) ? input : []) {
    if (!isObject(item) || item.type !== "function_call_output") continue;
    const match = text(item.call_id).match(/^call_hhmock_(\d{8})$/);
    if (match) latest = Math.max(latest, Number(match[1]));
  }
  return latest;
}

export function chooseTool(sequence, names, allowWrite = false) {
  const tools = TOOL_PLANS.filter(plan => names.has(plan.name));
  if (allowWrite && names.has("write")) tools.push(WRITE_PLAN(sequence));
  if (tools.length === 0) {
    if (names.has("LoadTool")) return { name: "LoadTool", arguments: { group: "standard" } };
    return null;
  }
  return tools[(sequence - 1) % tools.length];
}

function parseOptions(argv) {
  const options = { port: 18081, host: "127.0.0.1", maxTools: 0, delayMs: 2,
    longChars: 6200, chunkChars: 36, allowWrite: false };
  for (const arg of argv) {
    if (arg === "--allow-write") { options.allowWrite = true; continue; }
    const match = arg.match(/^--(port|max-tools|delay-ms|long-chars|chunk-chars)=(\d+)$/);
    if (!match) throw Error(`Unknown option: ${arg}`);
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value)) throw Error(`Invalid option: ${arg}`);
    const key = { port: "port", "max-tools": "maxTools", "delay-ms": "delayMs",
      "long-chars": "longChars", "chunk-chars": "chunkChars" }[match[1]];
    options[key] = value;
  }
  if (options.port > 65535 || options.delayMs > 500 || options.longChars > 100000
    || options.chunkChars < 1 || options.chunkChars > 4096 || options.maxTools > 100000)
    throw Error("Mock stress option out of range");
  return options;
}

function segments(sequence, length) {
  const prefix = `[MOCK ${sequence}] ${sequence % 2 ? "SHORT" : "LONG"} streaming commentary. `;
  const sentence = "Response stream is alive; the next tool runs only after this response ends. ";
  return (prefix + sentence.repeat(Math.ceil(Math.max(0, length - prefix.length) / sentence.length)))
    .slice(0, length);
}

async function requestBody(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 16 * 1024 * 1024) throw Error("Mock request exceeds 16 MiB");
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

const json = (res, status, value) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
};

export async function startMockResponsesProvider(settings = {}) {
  const opts = { ...parseOptions([]), ...settings };
  if (!Number.isSafeInteger(opts.port) || opts.port < 0 || opts.port > 65535)
    throw Error("Invalid port");
  let requests = 0, toolCalls = 0, shortStreams = 0, longStreams = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/stats")) {
      json(res, 200, { ok: true, model: MOCK_MODEL, requests, toolCalls, shortStreams,
        longStreams, maxTools: opts.maxTools, allowWrite: opts.allowWrite });
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      json(res, 404, { error: { type: "not_found", message: "Use POST /v1/responses" } });
      return;
    }
    let body;
    try { body = await requestBody(req); }
    catch (cause) {
      json(res, 400, { error: { type: "invalid_request_error", message: String(cause) } });
      return;
    }
    if (!isObject(body) || body.stream !== true || !Array.isArray(body.input)) {
      json(res, 400, { error: { type: "invalid_request_error",
        message: "Expected Responses request with stream=true and input array" } });
      return;
    }
    requests++;
    const sequence = lastCompletedSequence(body.input) + 1;
    const names = new Set((Array.isArray(body.tools) ? body.tools : [])
      .filter(isObject).map(tool => text(tool.name || tool.function?.name)));
    const finished = opts.maxTools > 0 && sequence > opts.maxTools;
    const plan = finished ? null : chooseTool(sequence, names, opts.allowWrite);
    const isLong = sequence % 2 === 0;
    if (isLong) longStreams++; else shortStreams++;
    const responseId = `resp_hhmock_${requests}`;
    const model = text(body.model) || MOCK_MODEL;
    let index = 0;
    const output = [];
    const created = Math.floor(Date.now() / 1000);
    const send = (event, values = {}) => {
      if (res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify({
        type: event, sequence_number: ++index, ...values,
      })}\n\n`);
    };
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive",
      "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const base = { id: responseId, object: "response", created_at: created, model,
      status: "in_progress", output: [] };
    send("response.created", { response: base });
    send("response.in_progress", { response: base });
    const messageId = `msg_hhmock_${requests}`;
    const message = { id: messageId, type: "message", role: "assistant",
      phase: plan ? "commentary" : "final_answer", status: "completed",
      content: [] };
    send("response.output_item.added", { output_index: 0,
      item: { ...message, status: "in_progress" } });
    const content = plan
      ? segments(sequence, isLong ? opts.longChars : 75)
      : `[MOCK] Completed ${opts.maxTools} tool calls. No edits were requested.`;
    const fragmentSize = isLong ? opts.chunkChars : Math.max(1, content.length / 3 | 0);
    for (let i = 0; i < content.length && !res.destroyed; i += fragmentSize) {
      send("response.output_text.delta", { item_id: messageId, output_index: 0,
        content_index: 0, delta: content.slice(i, i + fragmentSize) });
      if (opts.delayMs) await wait(opts.delayMs);
    }
    message.content = [{ type: "output_text", text: content, annotations: [] }];
    send("response.output_text.done", { item_id: messageId, output_index: 0,
      content_index: 0, text: content });
    send("response.output_item.done", { output_index: 0, item: message });
    output.push(message);
    if (plan && !res.destroyed) {
      const id = callId(sequence);
      const argumentText = JSON.stringify(plan.arguments);
      const item = { id: `fc_hhmock_${sequence}`, type: "function_call",
        call_id: id, name: plan.name, arguments: argumentText, status: "completed" };
      send("response.output_item.added", { output_index: 1,
        item: { ...item, arguments: "", status: "in_progress" } });
      for (let i = 0; i < argumentText.length && !res.destroyed; i += opts.chunkChars) {
        send("response.function_call_arguments.delta", { item_id: item.id,
          output_index: 1, delta: argumentText.slice(i, i + opts.chunkChars) });
        if (opts.delayMs) await wait(opts.delayMs);
      }
      send("response.function_call_arguments.done", { item_id: item.id,
        output_index: 1, arguments: argumentText });
      send("response.output_item.done", { output_index: 1, item });
      output.push(item);
      toolCalls++;
    }
    if (!res.destroyed) {
      const inputTokens = Math.max(1, Math.ceil(JSON.stringify(body.input).length / 4));
      const outputTokens = Math.ceil(content.length / 4) + 25;
      send("response.completed", { response: { ...base, status: "completed",
        completed_at: Math.floor(Date.now() / 1000), output,
        usage: { input_tokens: inputTokens, output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens },
      } });
      res.write("data: [DONE]\n\n");
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, resolve);
  });
  const address = server.address();
  const url = `http://${opts.host}:${address.port}/v1/responses`;
  return { url, stats: () => ({ requests, toolCalls, shortStreams, longStreams }),
    close: () => new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseOptions(process.argv.slice(2));
    const service = await startMockResponsesProvider(opts);
    console.log(`Homegrowth mock stress provider ready: ${service.url}`);
    console.log(`max-tools=${opts.maxTools} (0 = until Cancel), allow-write=${opts.allowWrite}`);
    console.log("Ctrl+C stops only the mock provider.");
  } catch (cause) {
    console.error(cause);
    process.exitCode = 1;
  }
}
