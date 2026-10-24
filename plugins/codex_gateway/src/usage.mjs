import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openCredentials } from "./credentials.mjs";
import { readLocalApiKey } from "./local_key.mjs";
import { DEFAULT_DATA_DIR } from "./config.mjs";

export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const failure = (type, message, data = [], causes = []) => ({
  source: "codex_gateway", operation: "read_usage", type, message, data, causes,
});

export function normalizeCodexUsage(payload, now = Date.now()) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Object.hasOwn(payload, "rate_limit"))
    throw failure("protocol_error", "API Codex không trả dữ liệu rate_limit.");
  const windows = [payload.rate_limit?.primary_window, payload.rate_limit?.secondary_window];
  const windowOf = seconds => {
    const value = windows.find(window => window?.limit_window_seconds === seconds);
    if (!value) return null;
    const used = value.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100)
      throw failure("protocol_error", "Phần trăm quota Codex không hợp lệ.");
    const reset = typeof value.reset_at === "number" && Number.isFinite(value.reset_at)
      ? value.reset_at * 1000 : typeof value.reset_after_seconds === "number" &&
        Number.isFinite(value.reset_after_seconds) && value.reset_after_seconds >= 0
        ? now + value.reset_after_seconds * 1000 : null;
    return { usedPercent: used, remainingPercent: 100 - used,
      resetsAt: reset !== null && Number.isFinite(reset) && Math.abs(reset) <= 8.64e15 ? reset : null };
  };
  return { fetchedAt: now, plan: typeof payload.plan_type === "string" ? payload.plan_type : null,
    limitReached: payload.rate_limit?.limit_reached === true,
    fiveHour: windowOf(18000), weekly: windowOf(604800) };
}

/** Read-only: never rotate OAuth behind the running gateway's credential owner. */
export async function readCodexUsage({ fetchImpl = fetch, key, dataDir =
  process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR, signal, clock = Date.now } = {}) {
  let credentials;
  try {
    const localKey = key === undefined ? readLocalApiKey() : key;
    if (!localKey) throw failure("authentication_error", "Chưa có khóa gateway. Hoàn tất cài đặt Codex trước.");
    credentials = openCredentials(await readFile(join(dataDir, "oauth.enc.json"), "utf8"), localKey);
  } catch (cause) {
    if (cause?.source === "codex_gateway") throw cause;
    throw failure("credential_error", "Không đọc được phiên Codex OAuth đã lưu.", [], [
      failure("system_error", cause instanceof Error ? cause.message : String(cause),
        [{ code: cause?.code ?? null }]),
    ]);
  }
  if (!credentials?.accessToken || !credentials?.accountId)
    throw failure("authentication_error", "Chưa đăng nhập Codex OAuth.");
  let response;
  try {
    response = await fetchImpl(USAGE_URL, { method: "GET", redirect: "error",
      headers: { Authorization: `Bearer ${credentials.accessToken}`,
        "ChatGPT-Account-Id": credentials.accountId, Accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000) });
  } catch (cause) {
    throw failure("network_error", "Không kết nối được API quota Codex.", [], [
      failure(cause?.name || "system_error", cause instanceof Error ? cause.message : String(cause)),
    ]);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw failure("http_error", response.status === 401
      ? "Phiên OAuth đã hết hạn. Hãy dùng gateway để làm mới phiên hoặc đăng nhập lại, rồi tải lại Usage."
      : `Không đọc được quota Codex (HTTP ${response.status}).`, [{ status_code: response.status }]);
  }
  let payload;
  try { payload = await response.json(); }
  catch (cause) { throw failure("protocol_error", "API quota không trả JSON hợp lệ.", [], [
    failure("parse_error", cause instanceof Error ? cause.message : String(cause)),
  ]); }
  return normalizeCodexUsage(payload, clock());
}
