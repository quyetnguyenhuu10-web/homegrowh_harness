import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { connectTunnel, getTunnelId, installTunnel, stopTunnel, tunnelClientInstalled,
  tunnelStatus, nodeRuntime } from "./tunnel.mjs";
import { nativeSecret, TUNNEL_SECRET_ID, withTunnelSecretFile } from "./secret-runtime.mjs";
import { readProxyKey, setupCredential } from "./credential.mjs";
import { prepareEngine } from "./prepare.mjs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const backendFile = fileURLToPath(new URL("./owned-cli.mjs", import.meta.url));
let transition = Promise.resolve();
function serial(task) {
  const result = transition.then(task);
  transition = result.catch(() => undefined);
  return result;
}
const normalize = () => {
  try { return tunnelStatus(); }
  catch { return { installed: false, process_running: false, healthy: false, ready: false }; }
};
export async function connectionState() {
  const status = normalize();
  let hasKey = false;
  try { hasKey = await nativeSecret("exists") === true; }
  catch { /* Native binary not built or secure storage temporarily unavailable. */ }
  return { connected: status.process_running === true && status.healthy === true
      && status.ready === true, installed: status.installed === true,
    processRunning: status.process_running === true, healthy: status.healthy === true,
    ready: status.ready === true, hasKey, secretId: TUNNEL_SECRET_ID };
}

async function startBackendIfMissing() {
  const { controlState } = await import("./setup-panel.mjs");
  const before = await controlState();
  if (before.ok && before.port === 20133) return { alreadyRunning: true };
  // An occupied 20133 without a valid Homegrowh identity must never be
  // overwritten by another provider process.
  const { connect } = await import("node:net");
  const occupied = await new Promise(resolve => {
    const socket = connect(20133, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
  });
  if (occupied) throw Error("Cổng 20133 đang có dịch vụ khác; không tự thay thế backend đang chạy.");
  if (!existsSync(backendFile)) throw Error("Không tìm thấy backend ChatGPT Web.");
  if (!readProxyKey()) await setupCredential();
  const child = spawn(nodeRuntime(), [backendFile], {
    windowsHide: true, detached: true, stdio: "ignore",
  });
  let startError = null;
  child.once("error", error => { startError = error; });
  child.unref(); // An independent long-lived backend, not owned by the setup panel.
  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const current = await controlState();
    if (current.ok && current.port === 20133) return { started: true };
    if (startError) throw Error("Không chạy được backend Node của Homegrowh.");
    if (child.exitCode !== null) break;
  }
  throw Error("Backend chưa sẵn sàng trên cổng 20133. Thử chạy lệnh backend thủ công ở bước 4.");
}

/** A single explicit click owns all effects. Never replace another live
 * tunnel, rotate an existing runtime, or expose the API key in command-line
 * arguments/logs. The durable copy is solely lib/secrets hh/chatgpt_web. */
export const connectSetup = (input = {}) => serial(async () => {
  const id = typeof input.tunnelId === "string" ? input.tunnelId.trim() : "";
  const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!/^tunnel_[a-f0-9]{32}$/.test(id))
    throw Error("Tunnel ID không hợp lệ. Hãy lấy đúng ID trong OpenAI Platform.");
  if (key && (key.length < 20 || key.length > 4096 || /[\r\n\0]/.test(key)))
    throw Error("API key không hợp lệ.");
  const live = normalize();
  if (live.process_running) {
    let current;
    try { current = getTunnelId(); }
    catch { throw Error("Có tunnel đang chạy nhưng không thể xác thực danh tính. Không thay thế phiên."); }
    if (current !== id)
      throw Error("Đang kết nối một Tunnel ID khác. Hãy chủ động Ngắt kết nối trước khi đổi.");
    if (!live.healthy || !live.ready)
      throw Error("Tunnel đang chạy nhưng chưa ready; không tự khởi động lại.");
    if (key) await nativeSecret("set", { value: key });
    return { connected: true, unchanged: true, message: "Tunnel đã kết nối. Không khởi động lại phiên đang chạy." };
  }
  if (!key && await nativeSecret("exists") !== true)
    throw Error("Nhập API key lần đầu để lưu an toàn trong lib/secrets.");
  if (key) await nativeSecret("set", { value: key });
  await startBackendIfMissing();
  if (!tunnelClientInstalled()) {
    try {
      await installTunnel();
    } catch (cause) {
      // A fresh installation may not have the pinned installer source yet.
      // This path installs the verified version only; it never signs in to
      // ChatGPT or modifies another provider's Codex configuration.
      if (!String(cause?.message ?? "").includes("engine not installed")) throw cause;
      await prepareEngine();
      await installTunnel();
    }
  }
  await withTunnelSecretFile(async runtimeKeyFile => {
    await connectTunnel({ tunnelId: id, runtimeKeyFile });
  });
  const finalStatus = normalize();
  if (!finalStatus.process_running || !finalStatus.healthy || !finalStatus.ready)
    throw Error("Tunnel-client chưa xác nhận healthy/ready sau khi kết nối.");
  return { connected: true, unchanged: false,
    message: "MCP Tunnel đã kết nối. Hãy mở ChatGPT và bật plugin để kiểm tra công cụ." };
});

export const disconnectSetup = () => serial(async () => {
  const state = normalize();
  if (state.process_running) stopTunnel();
  if (normalize().process_running)
    throw Error("Tunnel-client chưa xác nhận đã dừng.");
  // Keep the lib/secrets key for next connect. The independently running
  // browser backend is intentionally unaffected by disconnecting an MCP tunnel.
  return { connected: false, message: "Đã ngắt MCP Tunnel. Backend Chrome vẫn hoạt động độc lập." };
});

/** Desktop UI dispatch. The tunnel-client itself has synchronous operations
 * and must never run on Electron's Host thread. Keep a single ordered lane
 * so rapid Connect/Disconnect clicks cannot overtake each other. */
function transitionOffthread(action, input) {
  return serial(() => new Promise((done, fail) => {
    const worker = new Worker(new URL("./setup-connection.worker.mjs", import.meta.url), {
      workerData: { action, input },
    });
    let settled = false;
    worker.once("message", result => {
      settled = true;
      if (result?.ok) done(result.value);
      else fail(Error(result?.message || "Tunnel operation failed"));
    });
    worker.once("error", cause => { if (!settled) { settled = true; fail(cause); } });
    worker.once("exit", code => {
      if (!settled) { settled = true; fail(Error(`Tunnel worker exited (${code})`)); }
    });
  }));
}
export const connectSetupOffthread = input => transitionOffthread("connect", input);
export const disconnectSetupOffthread = () => transitionOffthread("disconnect", {});
