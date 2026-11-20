// @shared-leaf-reason: Gateway's authenticated quota endpoint and the separate Usage worker must use exactly one owned quota protocol, validation and banked-reset implementation. Both are genuine runtime consumers of this source; the worker must not run on the gateway event loop.
// @shared-leaf-alternatives: Moving quota into either process would create a worker dependency/cycle; two copies would diverge on redaction, reset idempotency and Codex OAuth. The canonical error normalizer is provided by each process owner.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

// Shared, authored quota protocol and gateway-owned OAuth access operations.
// Callers supply the canonical HHError normalizer: this leaf does not own it.

export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export const failure = (type, message, data = [], causes = []) => ({
  source: "codex_gateway", operation: "read_usage", type, message, data, causes,
});

export function normalizeCodexUsage(payload, now = Date.now()) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Object.hasOwn(payload, "rate_limit"))
    throw failure("protocol_error", "API Codex không trả dữ liệu rate_limit.");
  // The API chooses the quota period for each plan. Free accounts currently
  // return a 30-day primary window; Plus may return 5-hour and weekly windows.
  // Do not discard a valid window merely because its duration is unfamiliar.
  const windows = [payload.rate_limit?.primary_window, payload.rate_limit?.secondary_window]
    .filter(value => value != null).map(value => {
    const durationSeconds = value.limit_window_seconds;
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0)
      throw failure("protocol_error", "Chu kỳ quota Codex không hợp lệ.");
    const used = value.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100)
      throw failure("protocol_error", "Phần trăm quota Codex không hợp lệ.");
    const reset = typeof value.reset_at === "number" && Number.isFinite(value.reset_at)
      ? value.reset_at * 1000 : typeof value.reset_after_seconds === "number" &&
        Number.isFinite(value.reset_after_seconds) && value.reset_after_seconds >= 0
        ? now + value.reset_after_seconds * 1000 : null;
    return { durationSeconds, usedPercent: used, remainingPercent: 100 - used,
      resetsAt: reset !== null && Number.isFinite(reset) && Math.abs(reset) <= 8.64e15 ? reset : null };
  });
  const windowOf = seconds => {
    const value = windows.find(window => window.durationSeconds === seconds);
    if (!value) return null;
    const { usedPercent, remainingPercent, resetsAt } = value;
    return { usedPercent, remainingPercent, resetsAt };
  };
  return { fetchedAt: now, plan: typeof payload.plan_type === "string" ? payload.plan_type : null,
    limitReached: payload.rate_limit?.limit_reached === true,
    fiveHour: windowOf(18000), weekly: windowOf(604800), windows,
    ...(Number.isSafeInteger(payload.rate_limit_reset_credits?.available_count) &&
      payload.rate_limit_reset_credits.available_count >= 0
      ? { resetAvailableCount: payload.rate_limit_reset_credits.available_count } : {}) };
}

/** The gateway owns OAuth and supplies the current, possibly refreshed access token. */
export async function fetchCodexUsage({ fetchImpl = fetch, access, signal, clock = Date.now } = {}, normalizeError) {
  if (!access?.token || !access?.accountId)
    throw failure("authentication_error", "Chưa đăng nhập Codex OAuth.");
  let response;
  try {
    response = await fetchImpl(USAGE_URL, { method: "GET", redirect: "error",
      headers: { Authorization: `Bearer ${access.token}`,
        "ChatGPT-Account-Id": access.accountId, Accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000) });
  } catch (cause) {
    throw failure("network_error", "Không kết nối được API quota Codex.", [], [
      normalizeError(cause, { source: "codex_gateway", operation: "fetch_usage" }),
    ]);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw failure("http_error", response.status === 401
      ? "API quota Codex từ chối OAuth (HTTP 401). Kết nối gateway cục bộ không xác nhận quyền truy cập quota; hãy kiểm tra tài khoản hoặc đăng nhập lại."
      : `Không đọc được quota Codex (HTTP ${response.status}).`,
    [{ status_code: response.status, body_redacted: true }]);
  }
  let payload;
  try { payload = await response.json(); }
  catch (cause) { throw failure("protocol_error", "API quota không trả JSON hợp lệ.", [], [
    normalizeError(cause, { source: "codex_gateway", operation: "parse_usage" }),
  ]); }
  return normalizeCodexUsage(payload, clock());
}

/** A single credential owner handles refresh and quota fetch for each selected account. */
export async function readOwnedCodexUsage({ credentialManager, accountId, fetchImpl = fetch,
  signal, clock = Date.now } = {}, normalizeError) {
  const selected = accountId ?? credentialManager.status().activeAccountId;
  const access = await credentialManager.access(selected);
  return fetchCodexUsage({ fetchImpl, access, signal, clock }, normalizeError);
}

// Banked reset and usage are two views of the same rate-limit quota owner.
export const fail = (type, message, data = [], causes = []) => ({ source: "codex_gateway", operation: "banked_reset", type, message, data, causes });
export function validateResetRequest(accountId, consume, requestId, creditId) {
  if (typeof accountId !== "string" || !/^[a-f0-9]{64}$/.test(accountId))
    throw fail("validation_error", "Invalid reset account ID");
  if (consume && (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId) ||
      typeof creditId !== "string" || !creditId || creditId.length > 256))
    throw fail("validation_error", "Invalid reset redemption request");
}
export async function jsonRequest(url, options, fetchImpl, envelope = false, normalizeError, isHHError) {
  let response;
  try { response = await fetchImpl(url, { ...options, redirect: "error" }); }
  catch (cause) { throw fail("network_error", "Không nhận được kết quả đặt lại hạn mức. Không tự thử lại; hãy kiểm tra lại hạn mức trước khi tiếp tục.", [], [normalizeError(cause, { source: "codex_gateway", operation: "banked_reset_request" })]); }
  if (envelope && !response.ok) {
    let reply;
    try { reply = await response.json(); }
    catch (cause) { throw fail("protocol_error", "Gateway không trả JSON hợp lệ.", [{ status_code: response.status }], [normalizeError(cause, { source: "codex_gateway", operation: "parse_reset_reply" })]); }
    if (isHHError(reply?.error)) throw reply.error;
    throw fail("http_error", "Gateway từ chối yêu cầu đặt lại hạn mức.", [{ status_code: response.status }]);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw fail("http_error", `API lượt đặt lại hạn mức trả HTTP ${response.status}.`, [{ status_code: response.status, body_redacted: true }]);
  }
  try { return await response.json(); }
  catch (cause) { throw fail("protocol_error", "API lượt đặt lại hạn mức không trả JSON hợp lệ.", [], [normalizeError(cause, { source: "codex_gateway", operation: "parse_reset" })]); }
}
/** Only the live gateway credential owner resolves and refreshes OAuth. No auto-retry. */
export async function ownedCodexReset({ credentialManager, accountId, consume = false, requestId, creditId, fetchImpl = fetch, signal }, normalizeError, isHHError) {
  validateResetRequest(accountId, consume, requestId, creditId);
  const access = await credentialManager.access(accountId);
  if (!access?.token || !access?.accountId) throw fail("authentication_error", "Chưa đăng nhập Codex OAuth.");
  const payload = await jsonRequest("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits" + (consume ? "/consume" : ""), {
    method: consume ? "POST" : "GET",
    headers: { Authorization: `Bearer ${access.token}`, "ChatGPT-Account-Id": access.accountId,
      Accept: "application/json", ...(consume ? { "Content-Type": "application/json" } : {}) },
    ...(consume ? { body: JSON.stringify({ redeem_request_id: requestId, credit_id: creditId }) } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
  }, fetchImpl, false, normalizeError, isHHError);
  if (consume) {
    if (!["reset", "already_redeemed", "nothing_to_reset", "no_credit"].includes(payload?.code))
      throw fail("protocol_error", "Kết quả dùng lượt đặt lại không hợp lệ; hãy đọc lại hạn mức trước khi tiếp tục.");
    return { code: payload.code };
  }
  if (!Number.isSafeInteger(payload?.available_count) || payload.available_count < 0 || !Array.isArray(payload.credits))
    throw fail("protocol_error", "Danh sách lượt đặt lại hạn mức không hợp lệ.");
  const credits = payload.credits.filter(item => item?.status === "available").map(item => {
    if (typeof item.id !== "string" || !item.id || item.id.length > 256)
      throw fail("protocol_error", "Mã lượt đặt lại hạn mức không hợp lệ.");
    return { id: item.id, title: typeof item.title === "string" ? item.title : "Đặt lại hạn mức Codex",
      expiresAt: typeof item.expires_at === "string" && Number.isFinite(Date.parse(item.expires_at)) ? item.expires_at : null };
  });
  return { availableCount: payload.available_count, credits, requestId: randomUUID() };
}

// The authenticated quota client owns the gateway's authoritative connection configuration.
// Taken from 9Router Codex registry; may change with upstream revisions.
export const CODEX = Object.freeze({
  endpoint: "https://chatgpt.com/backend-api/codex/responses",
  authorizeUrl: "https://auth.openai.com/oauth/authorize",
  tokenUrl: "https://auth.openai.com/oauth/token",
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  scope: "openid profile email offline_access",
  callback: "http://localhost:1455/auth/callback",
  // Keep the protocol compatibility version aligned with a Codex client
  // verified against the models offered by this gateway. A 0.159.0 header
  // is rejected by the GPT-6.1 Sol upstream even when a newer CLI is installed.
  cliVersion: "0.167.1",
});

export const DEFAULT_PORT = 20128;
export const DEFAULT_DATA_DIR = join(homedir(), ".homegrowh", "codex-gateway");
