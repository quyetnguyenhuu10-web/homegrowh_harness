import { readLocalApiKey } from "./local_key.mjs";
import { createCredentialManager } from "./credentials.mjs";
import { DEFAULT_DATA_DIR, DEFAULT_PORT } from "./config.mjs";

/** Authenticated, read-only probe against the CURRENT gateway protocol.
 * 404 on GET /v1/responses is expected because that endpoint is POST only.
 * No prompt, OAuth rotation, or process restart is performed. */
export async function probeCodexGateway({ fetchImpl = fetch, key } = {}) {
  const credential = key === undefined ? readLocalApiKey() : key;
  if (!credential) return { running: false, verified: false, reason: "Chưa tạo khóa gateway cục bộ." };
  try {
    const response = await fetchImpl(`http://127.0.0.1:${DEFAULT_PORT}/v1/responses`, {
      method: "GET", headers: { Authorization: `Bearer ${credential}` },
      redirect: "error",
    });
    let reply = null;
    try { reply = await response.json(); }
    catch { return { running: true, verified: false,
      reason: "Gateway có phản hồi nhưng không đọc được giao thức trạng thái." }; }
    if (response.status === 404 && reply?.error?.message === "Unknown endpoint")
      return { running: true, verified: true, endpoint: `http://127.0.0.1:${DEFAULT_PORT}/v1/responses` };
    if (response.status === 401) return { running: true, verified: false,
      reason: "Cổng Codex đang sử dụng nhưng không chấp nhận khóa của bản cài hiện tại." };
    return { running: true, verified: false,
      reason: "Cổng Codex có phản hồi nhưng chưa xác minh đúng gateway." };
  } catch {
    return { running: false, verified: false, reason: "Chưa có phản hồi từ gateway ở cổng 20128." };
  }
}

/** Explicitly user-triggered Responses smoke test. Never run from panel
 * mounting, status refresh, registration or extension installation.
 * Stream completion is required; simply listing models is not proof. */
export async function testCodexResponse({ fetchImpl = fetch, key } = {}) {
  const credential = key === undefined ? readLocalApiKey() : key;
  if (!credential) return { ok: false, message: "Chưa có khóa gateway cục bộ." };
  try {
    const reply = await fetchImpl(`http://127.0.0.1:${DEFAULT_PORT}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json",
        Accept: "text/event-stream" },
      body: JSON.stringify({
        model: "codex/gpt-5.6-sol", input: "Trả lời ngắn gọn: Codex OK.",
        tools: [], stream: true, store: false,
      }),
      redirect: "error",
    });
    if (!reply.ok) return { ok: false,
      message: `Codex Gateway trả HTTP ${reply.status}; chưa có phản hồi hoàn tất.` };
    if (!reply.body) return { ok: false, message: "Codex Gateway chưa gửi stream." };
    const reader = reply.body.getReader();
    const decoder = new TextDecoder();
    let data = "", length = 0, terminal = "";
    const event = frame => {
      const json = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!json || json === "[DONE]") return;
      let payload;
      try { payload = JSON.parse(json); } catch { return; }
      if (["response.completed", "response.failed", "response.incomplete", "error"].includes(payload.type))
        terminal = payload.type;
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 1_000_000) {
        await reader.cancel("Codex smoke-test stream exceeded size limit");
        return { ok: false, message: "Phản hồi thử vượt dung lượng cho phép." };
      }
      data += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(data))) {
        event(data.slice(0, match.index));
        data = data.slice(match.index + match[0].length);
      }
    }
    if (data.trim()) event(data);
    return terminal === "response.completed"
      ? { ok: true, message: "Codex đã hoàn thành một lượt Responses thực tế (response.completed)." }
      : { ok: false, message: `Chưa xác nhận Codex hoàn tất phản hồi (${terminal || "không có terminal event"}).` };
  } catch {
    return { ok: false, message: "Không nhận được phản hồi thử từ Codex Gateway." };
  }
}

/** OAuth state from locally encrypted credentials. No access/refresh token,
 * account identifier, or encrypted blob crosses the renderer boundary. */
export async function readCodexAuthState({ key: suppliedKey } = {}) {
  let key;
  try { key = suppliedKey === undefined ? readLocalApiKey() : suppliedKey; }
  catch { return { hasKey: false, authenticated: false, authKnown: false,
    reason: "Không đọc được khóa Codex lưu bằng DPAPI." }; }
  if (!key) return { hasKey: false, authenticated: false, authKnown: true };
  try {
    const manager = createCredentialManager({ localApiKey: key, dataDir:
      process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR });
    await manager.load();
    const info = manager.status();
    return { hasKey: true, authenticated: info.connected === true,
      authKnown: true, expiresAt: Number.isFinite(info.expires_at) ? info.expires_at : null };
  } catch {
    return { hasKey: true, authenticated: false, authKnown: false,
      reason: "Không giải mã được phiên OAuth đã lưu. Không tự tạo lại khóa." };
  }
}
