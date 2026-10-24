import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readProxyKey } from "./credential.mjs";
import { Worker } from "node:worker_threads";

const extensionDirectory = fileURLToPath(new URL("../extension/", import.meta.url));
const tokenPath = join(homedir(), ".homegrowh", "chatgpt-web", "extension-token");
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const types = { "embedded.js": "text/javascript", "embedded.css": "text/css",
  "panel.html": "text/html" };
const panels = new Map();
const statusResult = (ok, message, extra = {}) => ({ ok, message, ...extra });

async function localGet(port, path, bearer) {
  // Pairing tokens are never sent to the renderer. No endpoint other than the
  // declared loopback ports is consulted and no browsing state is mutated.
  const headers = bearer ? { Authorization: `Bearer ${bearer}` } : {};
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers, redirect: "error", signal: AbortSignal.timeout(3500),
  });
  if (!res.ok) throw Error(`HTTP ${res.status}`);
  return res.json();
}

export async function controlState() {
  let token;
  try { token = (await readFile(tokenPath, "utf8")).trim(); }
  catch (error) {
    return statusResult(false, error?.code === "ENOENT"
      ? "Chưa có mã ghép nối Chrome. Chạy Homegrowh-owned provider để tạo mã."
      : "Không đọc được mã ghép nối.", { tokenAvailable: false });
  }
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(token))
    return statusResult(false, "Mã ghép nối có định dạng không hợp lệ.", { tokenAvailable: false });
  // Independent loopback instances must be probed in parallel: a slow
  // alternate port must not add several seconds after the primary probe.
  const results = await Promise.all([20133, 20137].map(port =>
    probeControlPort(port, token).catch(() => null)));
  const idle = results.find(state => state?.verified === true);
  const legacy = results.find(state => state?.ok === true);
  const seen = results.find(state => state?.browserSeenRecently === true);
  if (seen) return seen;
  if (idle || legacy) return idle ?? legacy;
  return statusResult(false, "Không xác minh được Homegrowh Control API trên các cổng 20133/20137.",
    { tokenAvailable: true });
}

/** Read-only version negotiation. A legacy, authenticated owned Control API
 * answers 404 Unknown control endpoint. That means the telemetry route is
 * missing, NOT that the already-working backend is offline. Do not hit
 * /v1/health or /v1/next: both mutate the Chrome heartbeat indicator. */
export async function probeControlPort(port, token, get = fetch) {
  const response = await get(`http://127.0.0.1:${port}/v1/status`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error", signal: AbortSignal.timeout(3500),
  });
  const data = await response.json();
  if (response.status === 200 && data?.control === "homegrowh-owned"
    && data.protocol === 1) {
    const seen = data.browserSeenRecently === true;
    return statusResult(true, seen
      ? "Chrome extension đã liên lạc với Control API gần đây."
      : "Control API đang hoạt động; chưa quan sát được Chrome liên lạc gần đây.", {
      port, verified: true, tokenAvailable: true,
      browserSeenRecently: seen,
      lastSeenAt: Number.isFinite(data.lastSeenAt) ? data.lastSeenAt : null,
    });
  }
  if (response.status === 404 && data?.error === "Unknown control endpoint")
    return statusResult(true,
      "Control API đang hoạt động và xác thực thành công. Phiên đang chạy là bản cũ chưa có /v1/status; không thể xác minh heartbeat Chrome từ trang này.", {
      port, verified: false, telemetryAvailable: false, tokenAvailable: true,
      browserSeenRecently: null,
    });
  return null;
}

async function providerState(controlPort) {
  let key;
  try { key = readProxyKey(); }
  catch { return statusResult(false, "Không đọc được credential của provider."); }
  if (!key) return statusResult(false, "Chưa cấu hình credential ChatGPT Web.");
  // Never treat a COS/browser-only legacy gateway as proof that this OWNED
  // Chrome extension is paired. Alternate Control API maps to alternate
  // Responses port; the two instances must not share a session identity.
  const candidates = controlPort === 20137 ? [20136] :
    controlPort === 20133 ? [20132] : [20132, 20136];
  let legacy = null;
  for (const port of candidates) {
    try {
      const catalog = await localGet(port, "/v1/models", key);
      const modelId = "chatgpt-web-cos/native-mcp";
      const match = Array.isArray(catalog?.data)
        ? catalog.data.find(item => item?.id === modelId) : null;
      if (!match) continue;
      const details = { port, modelId, endpoint: `http://127.0.0.1:${port}/v1/responses` };
      if (match.owned_browser === true)
        return statusResult(true, `Responses endpoint đang hoạt động, đã xác minh provider của model: ${modelId}`,
          { ...details, verified: true });
      // Older running responses providers omit owned_browser. A matching
      // authenticated model catalog proves that endpoint is alive, but does
      // not identify its browser owner or guarantee an actual completion.
      legacy ??= statusResult(true,
        `Responses endpoint trả về model ${modelId}. Bản đang chạy chưa có định danh owned_browser; chưa xác minh được chủ sở hữu hoặc lượt phản hồi.`,
        { ...details, verified: false });
    } catch { /* Distinct transport models can listen independently. */ }
  }
  if (legacy) return legacy;
  return statusResult(false, "Chưa xác nhận Responses endpoint do Homegrowh-owned Chrome provider sở hữu. Dịch vụ cũ có thể cần nạp bản cập nhật khi không còn lượt đang xử lý.");
}

export async function collectSetupStatus() {
  const chromeFilesPromise = stat(join(extensionDirectory, "manifest.json"))
    .then(file => file.isFile()).catch(() => false);
  const { connectionState } = await import("./setup-connection.mjs");
  const [chromeFiles, control, connection] = await Promise.all([
    chromeFilesPromise, controlState(), connectionState(),
  ]);
  const provider = await providerState(control.port);
  const tunnel = statusResult(connection.connected,
    connection.connected ? "OpenAI tunnel đang healthy và ready."
      : "Chưa xác nhận tunnel đã kết nối đầy đủ.",
    { installed: connection.installed, processRunning: connection.processRunning,
      connected: connection.connected });
  return {
    extension: statusResult(chromeFiles, chromeFiles
      ? "Thư mục Chrome extension đã có sẵn; cần xác nhận đã Load unpacked trong Chrome."
      : "Thiếu mã nguồn Chrome extension."),
    control, provider, tunnel, connection,
    // No personal paths, pairing tokens or tunnel IDs cross the UI boundary.
    // A model in the picker, a running HTTP server or even a healthy tunnel
    // is NOT evidence that a ChatGPT response was completed.
    ready: false,
  };
}

/** Diagnostics belong to a worker thread: the pinned tunnel-client CLI is
 * synchronous internally and must never freeze Electron's main event loop. */
export function setupStatus() {
  return new Promise((done, fail) => {
    const worker = new Worker(new URL("./setup-status.worker.mjs", import.meta.url));
    let settled = false;
    worker.once("message", payload => {
      settled = true;
      if (payload?.ok) done(payload.value);
      else fail(Error("Không thể kiểm tra trạng thái ChatGPT Web."));
    });
    worker.once("error", cause => { if (!settled) { settled = true; fail(cause); } });
    worker.once("exit", code => {
      if (!settled) { settled = true; fail(Error(`ChatGPT Web status worker exited (${code})`)); }
    });
  });
}

/** One user-initiated real Responses request in a NEW isolated conversation.
 * Never send the user's existing chat history or request any tools. No test is
 * sent during status refresh, installation or panel opening. */
export async function testProvider() {
  const control = await controlState();
  if (!control.ok || control.browserSeenRecently === false)
    return statusResult(false, "Chưa xác nhận Chrome extension liên lạc với Homegrowh Control API. Kiểm tra Chrome ở bước 1.");
  const provider = await providerState(control.port);
  if (!provider.ok) return { ok: false, message: provider.message };
  try {
    const state = tunnelStatus();
    if (!state.installed || !state.process_running || !state.healthy || !state.ready)
      return statusResult(false, "MCP tunnel chưa ready. Kiểm tra bước 4 trước khi chạy thử.");
  } catch {
    return statusResult(false, "Chưa kiểm tra được MCP tunnel. Không gửi yêu cầu thử khi thiếu xác nhận.");
  }
  const key = readProxyKey();
  const body = {
    model: provider.modelId, stream: true,
    hh_conversation_id: randomUUID(), tools: [],
    input: [{ role: "user", content: "Hãy trả lời đúng duy nhất: HH_WEB_READY" }],
  };
  const bodyBytes = Buffer.from(JSON.stringify(body));
  return new Promise((done) => {
    const req = httpRequest({
      hostname: "127.0.0.1", port: provider.port, method: "POST", path: "/v1/responses",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json",
        Accept: "text/event-stream", "Content-Length": bodyBytes.length },
    }, res => {
      let rest = "", output = "", terminal = null;
      res.setEncoding("utf8");
      res.on("data", part => {
        rest += part;
        if (rest.length > 2_000_000) { req.destroy(Error("Smoke-test response too large")); return; }
        let match;
        while ((match = /\r?\n\r?\n/.exec(rest))) {
          const frame = rest.slice(0, match.index);
          rest = rest.slice(match.index + match[0].length);
          const value = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          if (!value || value === "[DONE]") continue;
          let event;
          try { event = JSON.parse(value); } catch { continue; }
          if (event.type === "response.output_text.delta" && typeof event.delta === "string")
            output += event.delta;
          if (["response.completed", "response.failed", "response.incomplete", "error"].includes(event.type))
            terminal = event.type;
        }
      });
      res.on("error", error => done(statusResult(false, error.message)));
      res.on("end", () => done(statusResult(res.statusCode === 200 && terminal === "response.completed"
        && output.includes("HH_WEB_READY"),
      terminal === "response.completed"
        ? output.includes("HH_WEB_READY")
          ? "ChatGPT đã trả lời đúng và stream kết thúc bằng response.completed."
          : "Có response.completed nhưng nội dung thử không đúng."
        : `Chưa có phản hồi hoàn tất (HTTP ${res.statusCode}, terminal ${terminal ?? "không có"}).`,
      { terminal, responseConfirmed: terminal === "response.completed" && output.includes("HH_WEB_READY") })));
    });
    req.on("error", error => done(statusResult(false, `Không thực hiện được lượt thử: ${error.message}`)));
    req.end(bodyBytes);
  });
}

/** Private loopback static asset host; all setup actions travel by Host IPC,
 * not via an undocumented plugin-to-Chat-Workspace transport. */
export async function openSetupPanel(instanceId, rendererOrigin) {
  if (panels.has(instanceId)) throw Error("Setup panel instance already exists");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin)) throw Error("Invalid renderer origin");
  const prefix = `/${randomBytes(24).toString("hex")}/`;
  const server = createServer((req, res) => {
    const route = new URL(req.url, "http://127.0.0.1").pathname;
    const filename = route.startsWith(prefix) ? route.slice(prefix.length) : "";
    if (req.method !== "GET" || !Object.hasOwn(types, filename)) { res.writeHead(404); res.end(); return; }
    res.setHeader("Access-Control-Allow-Origin", rendererOrigin);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", types[filename]);
    void readFile(resolve(dist, filename)).then(body => res.end(body), () => {
      res.writeHead(404); res.end();
    });
  });
  await new Promise((yes, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", yes);
  });
  panels.set(instanceId, server);
  return { ready: true, url: `http://127.0.0.1:${server.address().port}${prefix}panel.html` };
}
export async function closeSetupPanel(instanceId) {
  const server = panels.get(instanceId);
  if (!server) return { closed: true };
  panels.delete(instanceId);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  return { closed: true };
}
