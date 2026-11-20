// Local scripted Responses SSE provider for the real Session V2 tool loop.
// No Host control shortcut: only Session's actual tool results advance the script.
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MODEL_ID = "hh-demo-extension";
export const EXTENSION_ID = "agent-demo-spark";
export const CALL_IDS = Object.freeze({
  load: "call_hhdemo_load", write: "call_hhdemo_write",
  list: "call_hhdemo_list", deploy: "call_hhdemo_deploy",
  open: "call_hhdemo_open"
});
const TEMPLATE_DIR = fileURLToPath(new URL("./extension-template/", import.meta.url));
const WRITE_ROOT = "plugins/" + EXTENSION_ID;
const MAX_BODY = 16 * 1024 * 1024;
const STEPS = Object.freeze({
  load: { name: "LoadTool", args: { group: "standard" },
    speech: "Tôi sẽ nạp nhóm công cụ để viết extension mới trong workspace." },
  write: { name: "write", speech: "Tôi đang tạo manifest, backend, bộ build và giao diện cho Agent Spark bằng công cụ ghi file thật." },
  list: { name: "ExtensionList", args: {},
    speech: "Source đã được ghi. Tôi sẽ hỏi Host về catalog extension trước khi gửi lệnh triển khai." },
  deploy: { name: "ExtensionDeploy", args: { extensionId: EXTENSION_ID, install: true },
    speech: "Tôi sẽ gửi extension vừa tạo tới Host. Bước này cần phê duyệt triển khai từ giao diện." },
  open: { name: "ExtensionOpen", args: { extensionId: EXTENSION_ID },
    speech: "Host xác nhận đã cài thành công. Tôi đang yêu cầu mở panel Agent Spark ngay trong ứng dụng." }
});

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const valueText = value => typeof value === "string" ? value : "";
const fail = message => ({ type: "invalid_request_error", message });

async function bodyJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY) throw Error("Responses request exceeds 16 MiB");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function sendJson(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(value));
}

async function templateWrites(templateDir) {
  const root = resolve(templateDir);
  const writes = [];
  const visit = async folder => {
    for (const entry of (await readdir(folder, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const full = join(folder, entry.name);
      // The model writes authored inputs; ExtensionDeploy builds artifacts.
      // A local preview build must not add dist/cache files to the tool call.
      if (folder === root && ["dist", "node_modules"].includes(entry.name)) continue;
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        const path = relative(root, full).split(sep).join("/");
        if (!path || path.startsWith("../") || path.includes("/../"))
          throw Error("Template file escaped its root");
        writes.push({ filePath: WRITE_ROOT + "/" + path, content: await readFile(full, "utf8") });
      } else throw Error("Template must contain regular files only: " + entry.name);
    }
  };
  await visit(root);
  if (writes.length < 6 || writes.length > 20 ||
      !["extension.toml", "plugin.json", "package.json", "src/plugin.public.mts",
        "src/panel/embedded.ts", "src/panel/embedded.css"].every(name =>
        writes.some(file => file.filePath === WRITE_ROOT + "/" + name)))
    throw Error("Demo extension template must have 6-20 valid required files");
  const plugin = JSON.parse(writes.find(file => file.filePath === WRITE_ROOT + "/plugin.json").content);
  if (plugin.id !== EXTENSION_ID) throw Error("Template plugin.json has wrong extension ID");
  const toml = writes.find(file => file.filePath === WRITE_ROOT + "/extension.toml").content;
  if (!toml.includes('id = "' + EXTENSION_ID + '"'))
    throw Error("Template extension.toml has wrong extension ID");
  return writes;
}

// The OpenAI Responses request contains function_call_output entries generated
// by Session V2 only after the corresponding real tool finishes.
export function completedTools(input) {
  const results = new Map();
  for (const item of Array.isArray(input) ? input : []) {
    if (!record(item) || item.type !== "function_call_output") continue;
    const id = valueText(item.call_id);
    if (Object.values(CALL_IDS).includes(id))
      results.set(id, valueText(item.output) || JSON.stringify(item.output ?? ""));
  }
  return results;
}
function reportedFailure(output) {
  const line = output.trim();
  if (!line || /<error>|status:\s*error|status:\s*unexpected host result/i.test(line))
    return line || "Kết quả công cụ rỗng";
  const parsed = (() => { try { return JSON.parse(line); } catch { return null; } })();
  if (record(parsed)) {
    if (parsed.error || parsed.status === "error" || parsed.ok === false ||
        parsed.results?.some?.(item => item.ok === false))
      return parsed.error?.message || line.slice(0, 500);
  }
  return null;
}
function checkStage(stage, output) {
  const failure = reportedFailure(output);
  if (failure) return "Lệnh " + STEPS[stage].name + " thất bại: " + failure.slice(0, 500);
  if (stage === "write") {
    if (!output.includes("Wrote file successfully.") && !output.includes('"ok":true'))
      return "Kết quả write chưa xác nhận file đã được ghi.";
  }
  if (stage === "list") {
    if (!output.includes("extensions:") && !output.trim().startsWith("[") &&
        !output.includes('"extensions"'))
      return "Host chưa trả về catalog extension hợp lệ.";
  }
  if (stage === "deploy") {
    if (!output.includes("published: true") || !output.includes("installed: true") ||
        !output.includes("extensionId: " + EXTENSION_ID))
      return "Host chưa xác nhận đã publish và install Agent Spark.";
  }
  if (stage === "open") {
    if (!output.includes("opened: true") ||
        !output.includes("extensionId: " + EXTENSION_ID))
      return "Host chưa xác nhận đã mở panel Agent Spark.";
  }
  return null;
}
export function chooseStep(input, availableTools) {
  const completed = completedTools(input);
  for (const stage of ["load", "write", "list", "deploy", "open"]) {
    if (!completed.has(CALL_IDS[stage])) continue;
    const failure = checkStage(stage, completed.get(CALL_IDS[stage]));
    if (failure) return { stage: "error", speech: "Đã dừng demo. " + failure };
  }
  if (completed.has(CALL_IDS.open))
    return { stage: "done", speech:
      "Đã hoàn tất demo trong phiên Session V2: agent ghi source vào plugins/" +
      EXTENSION_ID + ", Host xác nhận publish và install, sau đó mở thành công panel Agent Spark. " +
      "Bạn có thể bấm nút “Tạo một tia sáng” trong panel vừa mở." };
  const names = new Set((Array.isArray(availableTools) ? availableTools : [])
    .filter(record).map(tool => valueText(tool.name || tool.function?.name)));
  let stage;
  if (completed.has(CALL_IDS.deploy)) stage = "open";
  else if (completed.has(CALL_IDS.list)) stage = "deploy";
  else if (completed.has(CALL_IDS.write)) stage = "list";
  else if (names.has("write")) stage = "write";
  else if (completed.has(CALL_IDS.load)) return { stage: "error",
    speech: "Đã nạp standard nhưng Request tiếp theo vẫn thiếu công cụ write." };
  else stage = "load";
  if (!names.has(STEPS[stage].name)) return { stage: "error",
    speech: "Provider không nhận được tool " + STEPS[stage].name +
      " trong danh sách Session V2 được cấp. Đã dừng trước khi thực hiện thao tác tiếp theo." };
  return { stage, speech: STEPS[stage].speech };
}

const delay = ms => new Promise(done => setTimeout(done, ms));
async function streamResponse(res, body, plan, writes, options, responseNumber) {
  const responseId = "resp_hhdemo_" + responseNumber;
  const model = body.model;
  const created = Math.floor(Date.now() / 1000);
  const base = { id: responseId, object: "response", created_at: created,
    model, status: "in_progress", output: [] };
  const output = [];
  let sequence = 0;
  const send = (event, fields) => {
    if (!res.destroyed) res.write("event: " + event + "\n" +
      "data: " + JSON.stringify({ type: event, sequence_number: ++sequence, ...fields }) + "\n\n");
  };
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive",
    "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
  res.flushHeaders();
  send("response.created", { response: base });
  send("response.in_progress", { response: base });

  const itemId = "msg_hhdemo_" + responseNumber;
  const final = plan.stage === "done" || plan.stage === "error";
  const message = { id: itemId, type: "message", role: "assistant",
    phase: final ? "final_answer" : "commentary", status: "completed",
    content: [{ type: "output_text", text: plan.speech, annotations: [] }] };
  send("response.output_item.added", { output_index: 0,
    item: { ...message, content: [], status: "in_progress" } });
  const chunkSize = 22;
  for (let i = 0; i < plan.speech.length && !res.destroyed; i += chunkSize) {
    send("response.output_text.delta", { item_id: itemId, output_index: 0,
      content_index: 0, delta: plan.speech.slice(i, i + chunkSize) });
    if (options.delayMs) await delay(options.delayMs);
  }
  send("response.output_text.done", { item_id: itemId, output_index: 0,
    content_index: 0, text: plan.speech });
  send("response.output_item.done", { output_index: 0, item: message });
  output.push(message);

  if (!final && !res.destroyed) {
    const definition = STEPS[plan.stage];
    const args = plan.stage === "write" ? { writes } : definition.args;
    const argumentText = JSON.stringify(args);
    const call = { id: "fc_hhdemo_" + plan.stage, type: "function_call",
      call_id: CALL_IDS[plan.stage], name: definition.name, arguments: argumentText,
      status: "completed" };
    send("response.output_item.added", { output_index: 1,
      item: { ...call, arguments: "", status: "in_progress" } });
    for (let i = 0; i < argumentText.length && !res.destroyed; i += options.chunkChars) {
      send("response.function_call_arguments.delta", { item_id: call.id,
        output_index: 1, delta: argumentText.slice(i, i + options.chunkChars) });
      if (options.delayMs) await delay(options.delayMs);
    }
    send("response.function_call_arguments.done", { item_id: call.id,
      output_index: 1, arguments: argumentText });
    send("response.output_item.done", { output_index: 1, item: call });
    output.push(call);
  }
  if (res.destroyed) return;
  const inputTokens = Math.max(1, Math.ceil(JSON.stringify(body.input).length / 4));
  const outputTokens = Math.max(1, Math.ceil(
    plan.speech.length / 4 + (writes ? JSON.stringify(writes).length / 4 : 12)));
  send("response.completed", { response: { ...base, status: "completed",
    completed_at: Math.floor(Date.now() / 1000), output,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens } } });
  res.end("data: [DONE]\n\n");
}

export async function startMockProvider(settings = {}) {
  const options = { port: 18083, host: "127.0.0.1",
    delayMs: 9, chunkChars: 128, templateDir: TEMPLATE_DIR, ...settings };
  if (options.host !== "127.0.0.1" || !Number.isInteger(options.port) ||
      options.port < 0 || options.port > 65535 ||
      !Number.isInteger(options.delayMs) || options.delayMs < 0 ||
      options.delayMs > 250 || !Number.isInteger(options.chunkChars) ||
      options.chunkChars < 16 || options.chunkChars > 2048)
    throw Error("Invalid loopback mock provider options");
  let requests = 0, toolCalls = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/stats")) {
      sendJson(res, 200, { ok: true, model: MODEL_ID, extensionId: EXTENSION_ID,
        requests, toolCalls });
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      sendJson(res, 404, { error: fail("Use POST /v1/responses") }); return;
    }
    let body;
    try { body = await bodyJson(req); }
    catch (cause) { sendJson(res, 400, { error: fail(String(cause)) }); return; }
    if (!record(body) || body.model !== MODEL_ID || body.stream !== true ||
        !Array.isArray(body.input) || !Array.isArray(body.tools)) {
      sendJson(res, 400, { error: fail("Expected model hh-demo-extension, stream=true, input[] and tools[]") });
      return;
    }
    const plan = chooseStep(body.input, body.tools);
    let writes = null;
    if (plan.stage === "write") {
      try { writes = await templateWrites(options.templateDir); }
      catch (cause) {
        sendJson(res, 503, { error: { type: "template_unavailable",
          message: cause instanceof Error ? cause.message : String(cause) } }); return;
      }
    }
    requests += 1;
    if (STEPS[plan.stage]) toolCalls += 1;
    try { await streamResponse(res, body, plan, writes, options, requests); }
    catch (cause) {
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: { type: "stream_error",
        message: cause instanceof Error ? cause.message : String(cause) } });
    }
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port, options.host, resolveListen);
  });
  const address = server.address();
  return { url: "http://127.0.0.1:" + address.port + "/v1/responses",
    stats: () => ({ requests, toolCalls }),
    close: () => new Promise((resolveClose, rejectClose) =>
      server.close(error => error ? rejectClose(error) : resolveClose())) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = {};
    for (const arg of process.argv.slice(2)) {
      const match = arg.match(/^--(port|delay-ms|chunk-chars)=(\d+)$/);
      if (!match) throw Error("Unknown option " + arg);
      config[({ port: "port", "delay-ms": "delayMs", "chunk-chars": "chunkChars" })[match[1]]] = Number(match[2]);
    }
    const service = await startMockProvider(config);
    console.log("Agent Spark local mock provider ready: " + service.url);
    console.log("Real Session V2 tools: LoadTool -> write -> ExtensionList -> ExtensionDeploy -> ExtensionOpen");
    console.log("Ctrl+C stops only this local mock provider.");
  } catch (cause) {
    console.error(cause);
    process.exitCode = 1;
  }
}
