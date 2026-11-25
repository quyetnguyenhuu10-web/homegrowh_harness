import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { parse } from "smol-toml";
import { CODEX, DEFAULT_DATA_DIR, DEFAULT_PORT, readOwnedCodexUsage, ownedCodexReset } from "./quota.shared_leaf.mts";


const MAX_BODY = 64 * 1024 * 1024;
const LOGIN_TIMEOUT_MS = 300_000;

function secureEquals(received, expected) {
  if (typeof received !== "string") return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAuthenticated(value, apiKey) {
  if (typeof value !== "string") return false;
  const token = value.replace(/^Bearer\s+/i, "");
  return secureEquals(token, apiKey);
}

/** Read-only verification of a live gateway with an already obtained local
 * credential. Credential storage and DPAPI reads remain with their owner;
 * this gateway probe never rotates OAuth or starts a process. */
export async function probeCodexGatewayLive({ fetchImpl = fetch, key, normalizeError, isHHError } = {}) {
  const normalize_error = normalizeError, is_hh_error = isHHError;
  if (!key) return { running: false, verified: false, reason: "Chưa tạo khóa gateway cục bộ.", errors: [] };
  try {
    const response = await fetchImpl(`http://127.0.0.1:${DEFAULT_PORT}/v1/responses`, {
      method: "GET", headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
    });
    let reply = null;
    try { reply = await response.json(); }
    catch (cause) { return { running: true, verified: false,
      reason: "Gateway có phản hồi nhưng không đọc được giao thức trạng thái.",
      errors: [normalize_error(cause, { source: "codex_gateway", operation: "probe_gateway" })] }; }
    if (response.status === 404 && reply?.error?.message === "Unknown endpoint")
      return { running: true, verified: true, errors: [], endpoint: `http://127.0.0.1:${DEFAULT_PORT}/v1/responses` };
    const reason = response.status === 401
      ? "Cổng Codex đang sử dụng nhưng không chấp nhận khóa của bản cài hiện tại."
      : "Cổng Codex có phản hồi nhưng chưa xác minh đúng gateway.";
    return { running: true, verified: false, reason, errors: [{ source: "codex_gateway",
      operation: "probe_gateway", type: "protocol_error", message: reason,
      data: [{ status_code: response.status }], causes: is_hh_error(reply?.error) ? [reply.error] : [] }] };
  } catch (cause) {
    // A refused loopback connection means that no Gateway is running yet.
    // Keep other transport failures in errors for the UI to report.
    if (cause?.cause?.code === "ECONNREFUSED" || cause?.code === "ECONNREFUSED")
      return { running: false, verified: false, reason: "Chưa có phản hồi từ gateway ở cổng 20128.", errors: [] };
    return { running: false, verified: false, reason: "Chưa có phản hồi từ gateway ở cổng 20128.",
      errors: [normalize_error(cause, { source: "codex_gateway", operation: "probe_gateway" })] };
  }
}

function sendJsonReply(res, status, payload, is_hh_error) {
  if (payload.error && !is_hh_error(payload.error)) {
    const original = payload.error;
    payload = { ...payload, error: { source: "codex_gateway", operation: "http_request",
      type: original.type || "protocol_error", message: original.message || String(original),
      data: [{ status_code: status }], causes: [] } };
  }
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

async function readJson(req, maxBytes = MAX_BODY) {
  let size = 0;
  const pieces = [];
  for await (const piece of req) {
    size += piece.length;
    if (size > maxBytes) {
      const error = new Error("Request body is too large");
      error.status = 413;
      throw error;
    }
    pieces.push(piece);
  }
  try { return JSON.parse(Buffer.concat(pieces).toString("utf8")); }
  catch (cause) {
    const error = new Error("Invalid JSON request body", { cause });
    error.status = 400;
    throw error;
  }
}

function isLoopbackRequest(req) {
  const host = req.headers.host;
  const remote = req.socket.remoteAddress;
  return !!host
    && /^(?:127\.0\.0\.1|localhost):\d+$/.test(host)
    && (remote === "127.0.0.1" || remote === "::ffff:127.0.0.1" || remote === "::1")
    && !req.headers.origin;
}

// Chat Workspace passes the trusted conversation owner over the public HTTP
// boundary. Use that same identity for all Codex requests in the conversation.
function upstreamSessionId(req, payload) {
  const route = new URL(req.url, "http://127.0.0.1");
  const headerId = req.headers["x-hh-conversation-id"];
  const urlId = route.searchParams.get("hh_conversation_id");
  if (headerId !== undefined && urlId !== null && headerId !== urlId) {
    const error = new TypeError("X-HH-Conversation-Id conflicts with URL conversation ID");
    error.status = 400;
    throw error;
  }
  const conversationId = headerId ?? urlId ?? undefined;
  if (conversationId !== undefined) {
    if (typeof conversationId !== "string"
        || !/^[A-Za-z0-9_-]{1,160}$/.test(conversationId)) {
      const error = new TypeError("Invalid X-HH-Conversation-Id header");
      error.status = 400;
      throw error;
    }
    if (payload.prompt_cache_key !== undefined
        && payload.prompt_cache_key !== conversationId) {
      const error = new TypeError("X-HH-Conversation-Id conflicts with prompt_cache_key");
      error.status = 400;
      throw error;
    }
    payload.prompt_cache_key = conversationId;
    return conversationId;
  }
  // Standalone callers without a trusted owner remain isolated by default.
  return payload.prompt_cache_key || randomUUID();
}

export function createGateway({
  apiKey = process.env.CODEX_GATEWAY_API_KEY,
  port = DEFAULT_PORT,
  dataDir = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR,
  fetchImpl = fetch,
  credentialManager = null,
  accountOnly = false,
  vendorUrl = process.env.HH_VENDOR_URL,
  vendorControlGrant = process.env.HH_VENDOR_CONTROL_GRANT,
  // Injected credential fixtures are memory-only unless a database root is supplied.
  // Real gateway startup always uses the same configs/conversation.toml as the Host.
  cacheDatabaseRoot,
  // HTTP/SSE is the default upstream; WebSocket v2 requires explicit opt-in.
  websocketMode = process.env.CODEX_GATEWAY_UPSTREAM_TRANSPORT === "websocket" ? "auto" : "off",
  websocketIdlePingIntervalMs = 25000,
  websocketMaxConnectionAgeMs,
  websocketProbeTimeoutMs,
  websocketEndpoint = CODEX.endpoint.replace(/^https:/, "wss:"),
  WebSocketClass,
  onError = () => {},
  promptCacheTtl = process.env.CODEX_GATEWAY_PROMPT_CACHE_TTL,
  // An opt-in bounded audit trail; never logs prompts, keys or full payloads.
  onWebSocketDiagnostic = process.env.CODEX_GATEWAY_TRACE_CONTINUATION === "1"
    ? event => console.error("[codex_gateway:websocket] " + JSON.stringify(event))
    : null,
  // The owning Plugin Public entry composes transport and request semantics.
  // The gateway itself owns only the active HTTP/SSE and credential lifecycle.
  protocol,
  normalizeError,
  isHHError,
} = {}) {
  const normalize_error = normalizeError, is_hh_error = isHHError;
  const jsonReply = (res, status, payload) => sendJsonReply(res, status, payload, is_hh_error);
  if (typeof apiKey !== "string" || apiKey.length < 32) {
    throw { source: "codex_gateway", operation: "create_gateway", type: "validation_error",
      message: "CODEX_GATEWAY_API_KEY must have at least 32 characters", data: [], causes: [] };
  }
  if (promptCacheTtl !== undefined && promptCacheTtl !== ""
      && promptCacheTtl !== "30m" && promptCacheTtl !== "12h") {
    throw new TypeError("CODEX_GATEWAY_PROMPT_CACHE_TTL must be 30m or 12h");
  }
  // Reject production inference before resolving any legacy storage path.
  if (!accountOnly && port !== 0)
    throw Error("Legacy TypeScript inference is test-fixture only; start the Rust Vendor backend");
  if (!protocol) throw new TypeError("Codex request protocol operations are required");
  const { applyPromptCacheTtl, cachePrefixFingerprint, identifyLitePrefix,
    isResponsesLiteModel, serializeCodexWire, toCodexRequest, createCodexWebSocketTransport,
    WebSocketHandshakeError, requestTurn, createCodexTurnRouting } = protocol;
  const credentials = credentialManager || createCredentialManager({ localApiKey: apiKey, dataDir, fetchImpl, normalizeError });
  const activeRequests = new Set();
  if (websocketMode !== "auto" && websocketMode !== "off") {
    throw { source: "codex_gateway", operation: "create_gateway", type: "validation_error",
      message: "websocketMode must be auto or off", data: [], causes: [] };
  }
  // Resolve the Host database only after validating caller-supplied options.
  // A malformed TTL must report the TTL error even without runtimev2.toml.
  const selectedCacheRoot = accountOnly ? null : cacheDatabaseRoot === undefined
    ? (credentialManager ? null : codexCacheDatabaseRoot()) : cacheDatabaseRoot;
  const persistentIds = new Set();
  const diskState = selectedCacheRoot === null ? null
    : createCodexCacheState({ databaseRoot: selectedCacheRoot, secret: apiKey, normalizeError });
  const cacheState = diskState ? {
    load(owner, id) { return persistentIds.has(id) ? diskState.load(owner, id) : {}; },
    save(owner, id, patch) { if (persistentIds.has(id)) return diskState.save(owner, id, patch); },
  } : null;

  const turnRouting = accountOnly ? null : createCodexTurnRouting({ cacheState });
  const busyConversations = new Set();
  const websocket = !accountOnly && websocketMode === "auto"
    ? createCodexWebSocketTransport({ endpoint: websocketEndpoint, WebSocketClass, cacheState, turnRouting,
      onDiagnostic: onWebSocketDiagnostic,
      idlePingIntervalMs: websocketIdlePingIntervalMs,
      maxConnectionAgeMs: websocketMaxConnectionAgeMs,
      socketProbeTimeoutMs: websocketProbeTimeoutMs }) : null;
  const unsupportedWebSocketOwners = new Set();
  let server = null;
  let login = null, loginError = null;
  let serviceActive = false, refreshTimer = null, published = null, authorizationError = null;
  let nativeVerifierRegistered = false;
  let accountQueue = Promise.resolve();
  const serializeAccount = task => {
    const result = accountQueue.then(task);
    accountQueue = result.then(() => undefined, () => undefined);
    return result;
  };
  function vendorControlEndpoint(path) {
    let url;
    try { url = new URL(vendorUrl); } catch { throw Error("HH_VENDOR_URL must be an absolute vendor URL"); }
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === "https:" || (url.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))))
      throw Error("Vendor authorization requires HTTPS or loopback HTTP");
    if (typeof vendorControlGrant !== "string" || !vendorControlGrant.trim() || vendorControlGrant === apiKey)
      throw Error("HH_VENDOR_CONTROL_GRANT must be a separate control grant");
    return new URL(path, url);
  }
  async function vendorControlRequest(path, operation, method, value) {
    const endpoint = vendorControlEndpoint(path);
    let reply;
    try {
      reply = await fetchImpl(endpoint.href, {
        method, redirect: "error",
        headers: { Authorization: "Bearer " + vendorControlGrant,
          ...(value ? { "Content-Type": "application/json" } : {}) },
        ...(value ? { body: JSON.stringify(value) } : {}),
        signal: AbortSignal.timeout(20000),
      });
    } catch (cause) {
      throw { source: "codex_gateway", operation, type: "network_error",
        message: "Vendor control request failed", data: [{ code: cause?.cause?.code ?? cause?.code ?? null }], causes: [] };
    }
    if (!reply.ok) throw { source: "codex_gateway", operation, type: "http_error",
      message: "Vendor control request rejected", data: [{ status_code: reply.status }], causes: [] };
    let receipt;
    try { receipt = await reply.json(); }
    catch { throw { source: "codex_gateway", operation, type: "protocol_error",
      message: "Vendor control response is not a valid receipt", data: [], causes: [] }; }
    if (receipt?.error !== null || receipt?.value?.accepted !== true)
      throw { source: "codex_gateway", operation, type: "protocol_error",
        message: "Vendor control request was not acknowledged", data: [], causes: [] };
  }
  async function registerNativeVerifier() {
    if (nativeVerifierRegistered) return;
    await vendorControlRequest("/v1/native-auth", "register_native_verifier", "PUT", {
      key_sha256: createHash("sha256").update(apiKey, "utf8").digest("hex"),
    });
    nativeVerifierRegistered = true;
  }
  async function publishAuthorization(value) {
    await registerNativeVerifier();
    await vendorControlRequest("/v1/authorization", "publish_authorization", value ? "PUT" : "DELETE", value);
    published = value;
    authorizationError = null;
  }
  function clearRefreshTimer() {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  async function syncAuthorization(force = false) {
    clearRefreshTimer();
    if (!serviceActive) return;
    const selected = credentials.status().activeAccountId;
    try {
      await registerNativeVerifier();
      if (!selected) {
        if (force || published !== null || authorizationError) await publishAuthorization(null);
        return;
      }
      const access = await credentials.access(selected);
      const expires = credentials.status().expires_at;
      if (!Number.isSafeInteger(expires) || expires <= Date.now())
        throw Error("Selected Codex authorization has invalid expiry");
      const value = { access_token: access.token, account_id: access.accountId, expires_at_ms: expires };
      if (force || authorizationError || published?.access_token !== value.access_token ||
          published?.account_id !== value.account_id || published?.expires_at_ms !== expires)
        await publishAuthorization(value);
      // A single deadline replaces periodic polling. Avoid immediate loops
      // when a provider issues credentials shorter than the normal lead time.
      const remaining = expires - Date.now();
      const delay = remaining > REFRESH_LEAD_MS ? remaining - REFRESH_LEAD_MS : remaining;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void serializeAccount(() => syncAuthorization()).catch(onError);
      }, Math.max(1, Math.min(delay, 2147483647)));
      refreshTimer.unref();
    } catch (cause) {
      authorizationError = normalize_error(cause, { source: "codex_gateway", operation: "sync_authorization" });
      throw authorizationError;
    }
  }
  async function accountMutation(task, { revoke = false, requireSync = true } = {}) {
    return serializeAccount(async () => {
      if (!serviceActive) throw Error("Start the Codex account service first");
      if (revoke) {
        try { await publishAuthorization(null); }
        catch (cause) {
          authorizationError = normalize_error(cause, { source: "codex_gateway", operation: "clear_selection" });
          throw authorizationError;
        }
      }
      let result;
      try { result = await task(); }
      catch (cause) {
        // The quota operation may have refreshed the selected account before
        // the quota request itself failed. Do not discard that refresh.
        try { await syncAuthorization(revoke); }
        catch (syncCause) { onError(syncCause); }
        throw cause;
      }
      try { await syncAuthorization(); }
      catch (cause) {
        if (requireSync) throw cause;
        onError(cause);
      }
      return result;
    });
  }

  async function forward(req, res) {
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once("close", onClose);
    activeRequests.add(abort);
    let responseContentType = null;
    let reservedConversation = null;
    try {
      const payload = toCodexRequest(await readJson(req));
      const sessionId = upstreamSessionId(req, payload);
      const turn = requestTurn(req, payload);
      if (busyConversations.has(sessionId)) {
        const error = new Error("This Codex conversation already has an active request");
        error.status = 409;
        throw error;
      }
      busyConversations.add(sessionId);
      reservedConversation = sessionId;
      if (req.headers["x-hh-conversation-id"] !== undefined
          || new URL(req.url, "http://127.0.0.1").searchParams.has("hh_conversation_id"))
        persistentIds.add(sessionId);
      applyPromptCacheTtl(payload, promptCacheTtl);
      identifyLitePrefix(payload, sessionId);
      onWebSocketDiagnostic?.({ event: "cache_prefix", conversationId: sessionId,
        sha256: cachePrefixFingerprint(payload), model: payload.model });
      // Capture the manually selected account once per request. A concurrent
      // account switch must not replace the OAuth identity mid-stream.
      const selectedAccount = credentials.status().activeAccountId;
      const access = await credentials.access(selectedAccount);
      const headers = {
        Authorization: "Bearer " + access.token,
        "ChatGPT-Account-ID": access.accountId,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/" + CODEX.cliVersion,
        version: CODEX.cliVersion,
        // ChatGPT derives cache affinity from this exact hyphenated header.
        "session-id": sessionId,
        "thread-id": sessionId,
        "x-client-request-id": sessionId,
      };
      if (isResponsesLiteModel(payload.model)) {
        headers["x-openai-internal-codex-responses-lite"] = "true";
      }
      // Harness -> Gateway always uses HTTP/SSE. Gateway -> Codex also uses
      // HTTP/SSE by default; optional WS can fall back only before inference.
      const owner = `${selectedAccount ?? access.accountId}:${access.accountId}`;
      const routing = turnRouting.begin(owner, sessionId, turn);
      cacheState?.save(owner, sessionId, { identity: { sessionId, promptCacheKey: payload.prompt_cache_key },
        prefixFingerprint: cachePrefixFingerprint(payload), model: payload.model, request: payload });
      if (websocket && !unsupportedWebSocketOwners.has(owner)) {
        try {
          await websocket.stream({
            sessionId, owner, headers, payload, turn, signal: abort.signal,
            emit: async event => {
              if (abort.signal.aborted || res.destroyed)
                throw abort.signal.reason ?? new Error("Local Codex response consumer disconnected");
              if (!res.headersSent) {
                responseContentType = "text/event-stream";
                res.writeHead(200, {
                  "Content-Type": "text/event-stream",
                  "Cache-Control": "no-store",
                  "X-Content-Type-Options": "nosniff",
                });
                res.flushHeaders();
              }
              if (!res.write(`data: ${JSON.stringify(event)}\n\n`))
                await once(res, "drain", { signal: abort.signal });
            },
          });
          res.end();
          return;
        } catch (error) {
          if (!(error instanceof WebSocketHandshakeError)) throw error;
          unsupportedWebSocketOwners.add(owner);
        }
      }

      const upstream = await fetchImpl(CODEX.endpoint, {
        method: "POST", headers: { ...headers,
          ...(routing.token() ? { "x-codex-turn-state": routing.token() } : {}) },
        body: serializeCodexWire(payload), signal: abort.signal, redirect: "error",
      });

      // Codex's HTTP SSE stream captures this response header once per turn.
      // It is private routing state, never copied to the local response headers.
      if (upstream.ok) routing.capture(upstream.headers.get("x-codex-turn-state"));
      if (!upstream.ok) {
        const body = await upstream.text();
        let upstreamErrorBody;
        try { upstreamErrorBody = JSON.parse(body); } catch { /* Preserve non-JSON HTTP body below. */ }
        const error = is_hh_error(upstreamErrorBody?.error) ? upstreamErrorBody.error : {
          source: "codex_provider", operation: "request", type: "http_error",
          message: typeof upstreamErrorBody?.error?.message === "string" ? upstreamErrorBody.error.message : "Codex upstream HTTP " + upstream.status,
          data: [{ status_code: upstream.status, body }], causes: [],
        };
        onError(error);
        jsonReply(res, upstream.status, { error });
        return;
      }
      const contentType = upstream.headers.get("content-type") || "application/json";
      responseContentType = contentType;
      res.writeHead(upstream.status, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      // Make the SSE response observable before the upstream reader starts.
      // If the reader then fails before its first body chunk, an SSE error
      // event can still be delivered instead of a silent socket close.
      if (/text\/event-stream/i.test(contentType)) res.flushHeaders();
      if (!upstream.body) {
        res.end();
        return;
      }
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) await once(res, "drain", { signal: abort.signal });
      }
      res.end();
    } catch (cause) {
      if (res.destroyed || abort.signal.aborted) return;
      const error = normalize_error(cause, { source: "codex_gateway", operation: "forward" });
      onError(error);
      if (res.headersSent) {
        // Headers cannot be changed after streaming begins. Destroying the
        // socket here used to conceal the real upstream failure behind an
        // uninformative truncated SSE response / transport disconnect.
        if (/text\/event-stream/i.test(responseContentType || "")) {
          res.end("event: error\ndata: " + JSON.stringify({
            type: "error",
            error,
          }) + "\n\n");
        } else {
          res.destroy(); // Structured failure remains available through the owner/get_error.
        }
        return;
      }
      const status = cause?.status || error.data.find(item => item?.status_code)?.status_code
        || (cause instanceof TypeError ? 400 : error.message === "Codex OAuth login required" ? 503 : 502);
      // This is a loopback endpoint protected by its local API key. Keep the
      // original diagnostic instead of converting every upstream/refresh
      // failure into a generic gateway message.
      jsonReply(res, status, { error });
    } finally {
      if (reservedConversation !== null) busyConversations.delete(reservedConversation);
      activeRequests.delete(abort);
      res.off("close", onClose);
    }
  }

  async function readUsage(req, res, route) {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", onClose);
    activeRequests.add(abort);
    try {
      const id = route.searchParams.get("accountId");
      if (route.searchParams.getAll("accountId").length > 1 ||
          (id !== null && !/^[a-f0-9]{64}$/.test(id)) ||
          [...route.searchParams.keys()].some(key => key !== "accountId")) {
        jsonReply(res, 400, { value: null, error: {
          source: "codex_gateway", operation: "read_usage", type: "validation_error",
          message: "Invalid Codex account ID", data: [], causes: [],
        } });
        return;
      }
      // OAuth refresh and account selection stay in the gateway's single credential owner.
      const reset = route.pathname.startsWith("/v1/resets");
      const consume = route.pathname === "/v1/resets/consume";
      const body = consume ? await readJson(req, 4096) : {};
      const value = reset ? await ownedCodexReset({ credentialManager: credentials,
        accountId: id, consume, requestId: body.requestId, creditId: body.creditId, fetchImpl, signal: abort.signal }, normalize_error, is_hh_error) :
        await readOwnedCodexUsage({ credentialManager: credentials,
          accountId: id, fetchImpl, signal: abort.signal }, normalize_error);
      jsonReply(res, 200, { value, error: null });
    } catch (cause) {
      if (res.destroyed || abort.signal.aborted) return;
      const error = normalize_error(cause, { source: "codex_gateway", operation: "read_usage" });
      onError(error);
      const status = error.data.find(item => item?.status_code)?.status_code || 502;
      jsonReply(res, status, { value: null, error });
    } finally {
      activeRequests.delete(abort);
      res.off("close", onClose);
    }
  }

  // Account mutation belongs to the live gateway credential owner, including when
  // the panel is attached to an already running external Codex gateway.
  async function accountCommand(req, res, route) {
    try {
      if (route.search || req.method !== "POST") {
        jsonReply(res, 404, { error: { source: "codex_gateway", operation: "account_command",
          type: "validation_error", message: "Unknown account operation", data: [], causes: [] } });
        return;
      }
      let value;
      switch (route.pathname) {
        case "/v1/accounts/login": value = await beginLogin(); break;
        case "/v1/accounts/disconnect": value = await credentials.disconnectAccount(); break;
        case "/v1/accounts/select": {
          const body = await readJson(req, 4096);
          if (typeof body?.id !== "string" || !/^[a-f0-9]{64}$/.test(body.id))
            throw new TypeError("Invalid account ID");
          value = await credentials.selectAccount(body.id); break;
        }
        case "/v1/accounts/remove": {
          const body = await readJson(req, 4096);
          if (typeof body?.id !== "string" || !/^[a-f0-9]{64}$/.test(body.id))
            throw new TypeError("Invalid account ID");
          value = await credentials.removeAccount(body.id); break;
        }
        case "/v1/accounts/rename": {
          const body = await readJson(req, 4096);
          if (typeof body?.id !== "string" || !/^[a-f0-9]{64}$/.test(body.id) ||
              typeof body.label !== "string" || !body.label.trim() || body.label.trim().length > 80)
            throw new TypeError("Invalid account name");
          value = await credentials.renameAccount(body.id, body.label); break;
        }
        default: jsonReply(res, 404, { error: { source: "codex_gateway", operation: "account_command",
          type: "validation_error", message: "Unknown account operation", data: [], causes: [] } }); return;
      }
      jsonReply(res, 200, { value, error: null });
    } catch (cause) {
      const error = normalize_error(cause, { source: "codex_gateway", operation: "account_command" });
      onError(error);
      jsonReply(res, cause instanceof TypeError ? 400 : 409, { value: null, error });
    }
  }

  async function start() {
    if (accountOnly) {
      if (serviceActive) throw Error("Codex account service is already running");
      await credentials.load();
      nativeVerifierRegistered = false;
      serviceActive = true;
      try { await serializeAccount(() => syncAuthorization(true)); }
      catch (cause) { onError(cause); }
      return { endpoint: "http://127.0.0.1:" + DEFAULT_PORT + "/v1/responses", ...credentials.status() };
    }
    if (server) throw new Error("Codex gateway is already running");
    await credentials.load();
    const next = createServer((req, res) => {
      if (!isLoopbackRequest(req)) {
        jsonReply(res, 403, { error: { message: "Loopback only", type: "forbidden" } });
        return;
      }
      if (!isAuthenticated(req.headers.authorization, apiKey)) {
        jsonReply(res, 401, { error: { message: "Unauthorized", type: "unauthorized" } });
        return;
      }
      const route = new URL(req.url, "http://127.0.0.1");
      if ((req.method === "GET" && ["/v1/usage", "/v1/resets"].includes(route.pathname)) ||
          (req.method === "POST" && route.pathname === "/v1/resets/consume")) {
        void readUsage(req, res, route);
        return;
      }
      if (route.pathname.startsWith("/v1/accounts/")) {
        void accountCommand(req, res, route);
        return;
      }
      if (req.method !== "POST" || route.pathname !== "/v1/responses"
          || [...route.searchParams.keys()].some(key => key !== "hh_conversation_id")
          || route.searchParams.getAll("hh_conversation_id").length > 1) {
        jsonReply(res, 404, { error: { message: "Unknown endpoint", type: "not_found" } });
        return;
      }
      void forward(req, res);
    });
    try {
      next.listen(port, "127.0.0.1");
      await Promise.race([once(next, "listening"), once(next, "error").then(([err]) => { throw err; })]);
      server = next;
    } catch (error) {
      next.close();
      throw error;
    }
    return {
      endpoint: "http://127.0.0.1:" + next.address().port + "/v1/responses",
      ...credentials.status(),
    };
  }

  async function beginLogin() {
    if (!server && !serviceActive) throw new Error("Start the account service before OAuth login");
    if (login) return { authorize_url: login.url, callback: CODEX.callback };
    loginError = null;
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(24).toString("base64url");
    const params = {
      response_type: "code", client_id: CODEX.clientId, redirect_uri: CODEX.callback,
      scope: CODEX.scope, code_challenge: challenge, code_challenge_method: "S256",
      id_token_add_organizations: "true", codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs", state,
    };
    // 9Router encodes OAuth scopes as %20, not URLSearchParams' + encoding.
    const authUrl = CODEX.authorizeUrl + "?" + Object.entries(params)
      .map(([name, value]) => encodeURIComponent(name) + "=" + encodeURIComponent(value))
      .join("&");

    let timer;
    const callback = createServer(async (req, res) => {
      const url = new URL(req.url || "/", CODEX.callback);
      if (req.method !== "GET" || url.pathname !== "/auth/callback") {
        jsonReply(res, 404, { error: "Not found" });
        return;
      }
      if (!secureEquals(url.searchParams.get("state"), state)) {
        jsonReply(res, 400, { error: "OAuth state mismatch" });
        return;
      }
      const code = url.searchParams.get("code");
      if (!code || url.searchParams.has("error")) {
        loginError = { source: "codex_gateway", operation: "begin_login", type: "authentication_error",
          message: "OAuth login declined or missing code", data: [], causes: [] };
        onError(loginError);
        jsonReply(res, 400, { error: loginError });
        return;
      }
      try {
        const response = await fetchImpl(CODEX.tokenUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code", client_id: CODEX.clientId,
            code, redirect_uri: CODEX.callback, code_verifier: verifier,
          }),
        });
        if (!response.ok) throw { source: "codex_gateway", operation: "exchange_oauth", type: "http_error",
          message: "OAuth token exchange failed", data: [{ status_code: response.status,
            api: "oauth/token", body_redacted: true }], causes: [] };
        let tokens;
        try { tokens = await response.json(); }
        catch {
          throw { source: "codex_gateway", operation: "exchange_oauth", type: "protocol_error",
            message: "OAuth exchange returned invalid token JSON", data: [{ api: "JSON.parse",
              status_code: response.status, redacted_fields: ["body", "parse_message", "stack"] }], causes: [] };
        }
        if (accountOnly) await accountMutation(() => credentials.saveTokens(tokens), { requireSync: false });
        else await credentials.saveTokens(tokens);
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Codex account saved. You can return to the application.");
      } catch (cause) {
        loginError = normalize_error(cause, { source: "codex_gateway", operation: "exchange_oauth" });
        onError(loginError);
        jsonReply(res, 502, { error: loginError });
      } finally {
        clearTimeout(timer);
        callback.close();
        login = null;
      }
    });
    try {
      callback.listen(1455, "localhost");
      await Promise.race([
        once(callback, "listening"),
        once(callback, "error").then(([error]) => { throw error; }),
      ]);
    } catch (error) {
      callback.close();
      throw error;
    }
    timer = setTimeout(() => {
      callback.close();
      login = null;
      loginError = { source: "codex_gateway", operation: "begin_login", type: "timeout_error",
        message: "Codex OAuth login timed out", data: [{ timeout_ms: LOGIN_TIMEOUT_MS }], causes: [] };
      onError(loginError);
    }, LOGIN_TIMEOUT_MS);
    timer.unref();
    login = { server: callback, url: authUrl, timer };
    return { authorize_url: login.url, callback: CODEX.callback };
  }

  async function stop() {
    if (accountOnly) {
      await serializeAccount(async () => {
        serviceActive = false;
        clearRefreshTimer();
        published = null;
        nativeVerifierRegistered = false;
      });
    }
    if (login) {
      clearTimeout(login.timer);
      login.server.close();
      login = null;
    }
    for (const request of activeRequests) request.abort();
    websocket?.stop();

    turnRouting?.clear();
    unsupportedWebSocketOwners.clear();
    if (!server) return;
    const existing = server;
    server = null;
    await new Promise((resolve, reject) => existing.close((error) => error ? reject(error) : resolve()));
  }

  return {
    start: async () => {
      try { return await start(); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "start" }); }
    },
    beginLogin: async () => {
      try { return await beginLogin(); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "begin_login" }); }
    },
    stop: async () => {
      try { return await stop(); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "stop" }); }
    },
    selectAccount: async id => {
      try {
        if (accountOnly && !credentials.status().accounts.some(item => item.id === id && (item.hasCredentials ?? item.connected)))
          throw Error("Unknown Codex account or missing OAuth credentials");
        return accountOnly ? await accountMutation(() => credentials.selectAccount(id), { revoke: true }) : await credentials.selectAccount(id);
      }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "select_account" }); }
    },
    disconnectAccount: async () => {
      try { return accountOnly ? await accountMutation(() => credentials.disconnectAccount(), { revoke: true }) : await credentials.disconnectAccount(); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "disconnect_account" }); }
    },
    removeAccount: async id => {
      try { return accountOnly ? await accountMutation(() => credentials.removeAccount(id),
        { revoke: credentials.status().activeAccountId === id }) : await credentials.removeAccount(id); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "remove_account" }); }
    },
    renameAccount: async (id, label) => {
      try { return accountOnly ? await accountMutation(() => credentials.renameAccount(id, label), { requireSync: false }) : await credentials.renameAccount(id, label); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "rename_account" }); }
    },
    readUsage: (accountId, signal) => accountMutation(() => readOwnedCodexUsage({
      credentialManager: credentials, accountId, fetchImpl, signal }, normalize_error), { requireSync: false }),
    resetUsage: (input, signal) => accountMutation(() => ownedCodexReset({
      credentialManager: credentials, ...input, fetchImpl, signal }, normalize_error, is_hh_error), { requireSync: false }),
    status: () => ({
      running: !!server || serviceActive, authorizationSynced: accountOnly ? serviceActive && !authorizationError : undefined,
      login_pending: login !== null, errors: [loginError, authorizationError].filter(Boolean),
      endpoint: server ? "http://127.0.0.1:" + server.address().port + "/v1/responses" : null,
      ...credentials.status(),
    }),
  };
}

// One gateway owns its authenticated encrypted conversation cache lifecycle.
export function codexCacheDatabaseRoot() {
  // Desktop selects runtimev2.toml for the extension worker. Setup places
  // conversation.toml beside that file. Never read the distribution template
  // from resources/app/configs, which deliberately has no user database.
  const runtimeConfig = process.env.HH_RUNTIME_CONFIG_PATH;
  if (!runtimeConfig || !isAbsolute(runtimeConfig))
    throw new Error("Codex cache requires the Host runtimev2.toml path (HH_RUNTIME_CONFIG_PATH)");
  const configuration = join(dirname(runtimeConfig), "conversation.toml");
  const root = parse(readFileSync(configuration, "utf8"))?.storage?.conversation_db_directory;
  if (typeof root !== "string" || !isAbsolute(root)) throw new Error("Codex cache requires an absolute conversation database root");
  return root;
}

// An ID identifies an existing conversation, not a user-controlled filesystem path.
// Current Host storage uses Database/<sessionId>; older installations also
// used Database/<project>/<sessionId>. Resolve both under the configured Host
// database root, never relative to the Gateway's working directory.
export function createCodexCacheState({ databaseRoot, secret, normalizeError }) {
  const normalize_error = normalizeError;
  const key = createHash("sha256").update("hh-codex-cache-state-v1\0").update(secret).digest();
  const root = resolve(databaseRoot);
  function fileFor(sessionId) {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(sessionId) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(sessionId))
      throw new Error("Invalid Codex cache conversation ID");
    const rootReal = realpathSync(root);
    const matches = [];
    function addConversationDirectory(path) {
      let stat;
      try { stat = lstatSync(path); } catch (cause) { if (cause.code === "ENOENT") return; throw cause; }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe Codex cache conversation directory");
      const suffix = relative(rootReal, realpathSync(path));
      if (suffix.startsWith("..") || isAbsolute(suffix)) throw new Error("Codex cache path escaped database root");
      matches.push(path);
    }
    // The current Host stores each conversation directly under the database
    // root. The pre-project layout below is retained for existing histories.
    addConversationDirectory(join(root, sessionId));
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      addConversationDirectory(join(root, entry.name, sessionId));
    }
    if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous Codex cache conversation ID" : "Codex cache conversation directory not found");
    const file = join(matches[0], "codex-cache.sqlite");
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Unsafe Codex cache state file");
    } catch (cause) { if (cause.code !== "ENOENT") throw cause; }
    return file;
  }
  function aad(owner, sessionId) { return Buffer.from(JSON.stringify([1, owner, sessionId])); }
  function seal(state, owner, sessionId) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(owner, sessionId));
    const plain = Buffer.from(JSON.stringify(state));
    try { return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]); }
    finally { plain.fill(0); }
  }
  function unseal(blob, owner, sessionId) {
    const bytes = Buffer.from(blob);
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(aad(owner, sessionId)); decipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
    try {
      const state = JSON.parse(plain.toString("utf8"));
      if (!state || typeof state !== "object" || Array.isArray(state) || state.version !== 1)
        throw new Error("Unsupported cache state");
      return state;
    }
    catch { throw new Error("Codex cache state payload is invalid; retained on disk, not reset"); }
    finally { plain.fill(0); }
  }
  function operate(owner, sessionId, patch) {
    let db;
    try {
      db = new DatabaseSync(fileFor(sessionId));
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
      // Append-only revisions: failures/stop/restart never erase an earlier record.
      db.exec("CREATE TABLE IF NOT EXISTS cache_revisions (revision INTEGER PRIMARY KEY, owner TEXT NOT NULL, payload BLOB NOT NULL)");
      db.exec("CREATE INDEX IF NOT EXISTS cache_owner_revision ON cache_revisions(owner, revision DESC)");
      if (patch !== undefined) db.exec("BEGIN IMMEDIATE");
      const ownerKey = createHash("sha256").update(owner).digest("hex");
      const row = db.prepare("SELECT payload FROM cache_revisions WHERE owner=? ORDER BY revision DESC LIMIT 1").get(ownerKey);
      const state = row ? unseal(row.payload, owner, sessionId) : {};
      // Old revisions may contain routing cookies. Never expose or copy them
      // into a new revision: Codex keeps infrastructure cookies in RAM only.
      const { routingPins: _legacyRoutingPins, ...current } = state;
      if (patch === undefined) return current;
      const { routingPins: _discardedRoutingPins, ...safePatch } = patch;
      const updated = { ...current, ...safePatch, version: 1 };
      if (JSON.stringify(updated) === JSON.stringify(state)) { db.exec("COMMIT"); return state; }
      db.prepare("INSERT INTO cache_revisions(owner,payload) VALUES(?,?)").run(ownerKey, seal(updated, owner, sessionId));
      db.exec("COMMIT");
      return updated;
    } catch (cause) {
      // A missing/corrupt/unwritable state must not become an invisible cold start.
      throw normalize_error(cause, { source: "codex_gateway", operation: "cache_state" });
    } finally { db?.close(); }
  }
  return {
    load(owner, sessionId) { return operate(owner, sessionId); },
    save(owner, sessionId, patch) { return operate(owner, sessionId, patch); },
  };
}

// Credential vault, token refresh and authenticated gateway share this ownership boundary.
const REFRESH_LEAD_MS = 600_000;
const ID_PATTERN = /^[a-f0-9]{64}$/;
const keyOf = identity => createHash("sha256").update(identity).digest("hex");

export function sealCredentials(credentials, secret) {
  const salt = randomBytes(16), iv = randomBytes(12), key = scryptSync(secret, salt, 32);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials), "utf8"), cipher.final()]);
    return JSON.stringify({ version: 1, salt: salt.toString("base64"), iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
  } finally { key.fill(0); }
}
export function openCredentials(serialized, secret) {
  let payload;
  try { payload = JSON.parse(serialized); }
  catch {
    throw { source: "codex_gateway", operation: "open_credentials", type: "protocol_error",
      message: "Encrypted credential JSON is invalid", data: [{ api: "JSON.parse",
        redacted_fields: ["encrypted_blob", "parse_message", "stack"] }], causes: [] };
  }
  if (payload.version !== 1) throw Error("Unsupported encrypted credential format");
  const key = scryptSync(secret, Buffer.from(payload.salt, "base64"), 32);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, "base64")), decipher.final()]);
    try { return JSON.parse(plain.toString("utf8")); }
    catch {
      throw { source: "codex_gateway", operation: "decrypt_credentials", type: "protocol_error",
        message: "Decrypted credential JSON is invalid", data: [{ api: "JSON.parse",
          redacted_fields: ["plaintext", "parse_message", "stack"] }], causes: [] };
    } finally { plain.fill(0); }
  } finally { key.fill(0); }
}
function claims(idToken) {
  if (typeof idToken !== "string" || idToken.split(".").length !== 3) return null;
  try { return JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8")); }
  catch { return null; }
}
export function getAccountId(idToken) {
  const data = claims(idToken);
  return data?.["https://api.openai.com/auth"]?.chatgpt_account_id || data?.account_id || null;
}
async function writeAtomic(file, content, normalize_error) {
  const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
  await writeFile(temp, content, { mode: 0o600, flag: "wx" });
  try { await rename(temp, file); }
  catch (error) {
    try { await rm(temp, { force: true }); }
    catch (cleanup) {
      throw { source: "codex_gateway", operation: "persist_credentials", type: "dependency_error",
        message: "Credential write and cleanup failed", data: [{ path: file }], causes: [
          normalize_error(error, { source: "codex_gateway", operation: "rename_credentials" }),
          normalize_error(cleanup, { source: "codex_gateway", operation: "remove_temporary_credentials" }),
        ] };
    }
    throw error;
  }
}
export function createCredentialManager({ localApiKey, dataDir, fetchImpl = fetch, clock = () => Date.now(), normalizeError }) {
  const normalize_error = normalizeError;
  if (typeof localApiKey !== "string" || localApiKey.length < 32)
    throw Error("CODEX_GATEWAY_API_KEY must have at least 32 characters");
  const directory = join(dataDir, "accounts"), legacy = join(dataDir, "oauth.enc.json");
  const selectionFile = join(directory, "selected.json");
  const accounts = new Map(), refreshTasks = new Map();
  let active = null, loaded = false;
  const pathOf = id => join(directory, id + ".enc.json");
  const required = id => {
    if (!loaded) throw Error("Codex credentials not loaded");
    const chosen = id ?? active;
    if (!chosen || !ID_PATTERN.test(chosen) || !accounts.has(chosen))
      throw Error("Unknown Codex account");
    return chosen;
  };
  async function persist(id, data) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomic(pathOf(id), sealCredentials(data, localApiKey), normalize_error);
    accounts.set(id, data);
  }
  async function load() {
    if (loaded) return status();
    const found = new Map();
    let paths = [];
    try { paths = await readdir(directory); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    for (const filename of paths) {
      if (!/^[0-9a-f]{64}\.enc\.json$/.test(filename)) continue;
      const data = openCredentials(await readFile(join(directory, filename), "utf8"), localApiKey);
      if (typeof data?.accountId !== "string" || keyOf(data.accountId) + ".enc.json" !== filename)
        throw Error("Codex account vault identity mismatch");
      found.set(keyOf(data.accountId), data);
    }
    let legacyId = null;
    try {
      const data = openCredentials(await readFile(legacy, "utf8"), localApiKey);
      if (typeof data?.accountId === "string" && data.accessToken) {
        legacyId = keyOf(data.accountId);
        if (!found.has(legacyId)) found.set(legacyId, data);
      }
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
    let selected = null, hasSelection = false;
    try {
      const item = JSON.parse(await readFile(selectionFile, "utf8"));
      if (item.version !== 1 || (item.id !== null && !ID_PATTERN.test(item.id)))
        throw Error("Invalid Codex account selection");
      selected = item.id;
      hasSelection = true;
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
    for (const [id, item] of found) accounts.set(id, item);
    // An explicit disconnect must not silently reactivate a different login on restart.
    active = hasSelection ? (selected && found.has(selected) ? selected : null) : legacyId;
    loaded = true;
    return status();
  }
  function status() {
    const data = accounts.get(active);
    return { connected: !!data?.accessToken, hasCredentials: !!data?.accessToken, selectedAccountId: active, account_id: data?.accountId || null,
      expires_at: data?.expiresAt || null, activeAccountId: active,
      accounts: [...accounts].map(([id, item]) => ({
        id, label: item.label || "Codex " + id.slice(0, 8), selected: active === id,
        connected: !!item.accessToken, hasCredentials: !!item.accessToken, expiresAt: item.expiresAt || null,
      })) };
  }
  async function selectAccount(id) {
    const chosen = required(id), data = accounts.get(chosen);
    if (!data.accessToken) throw Error("Selected account has no OAuth credentials");
    // The legacy file is never modified; promote its snapshot only on explicit selection.
    try { await readFile(pathOf(chosen)); }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await persist(chosen, data);
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomic(selectionFile, JSON.stringify({ version: 1, id: chosen }), normalize_error);
    active = chosen;
    return status();
  }
  async function saveTokens(tokens) {
    if (!loaded) await load();
    if (!tokens?.access_token || !tokens?.refresh_token)
      throw Error("OAuth response missing access_token or refresh_token");
    const accountId = getAccountId(tokens.id_token);
    if (!accountId) throw Error("ChatGPT account ID missing in OAuth id_token");
    const id = keyOf(accountId), older = accounts.get(id), profile = claims(tokens.id_token);
    const label = typeof profile?.email === "string" && profile.email.length <= 254 ?
      profile.email : older?.label || "Codex " + id.slice(0, 8);
    await persist(id, { accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
      accountId, label, expiresAt: clock() + Number(tokens.expires_in || 3600) * 1000 });
    // OAuth registration never activates an account; Connect is explicit.
    return status();
  }
  async function disconnectAccount() {
    if (!loaded) await load();
    // Keep every encrypted login; only deactivate the current choice.
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomic(selectionFile, JSON.stringify({ version: 1, id: null }), normalize_error);
    active = null;
    return status();
  }
  async function renameAccount(id, label) {
    const chosen = required(id);
    if (typeof label !== "string" || !label.trim() || label.trim().length > 80)
      throw Error("Codex account label must contain 1 to 80 characters");
    await refreshTasks.get(chosen);
    await persist(chosen, { ...accounts.get(chosen), label: label.trim() });
    return status();
  }
  async function removeAccount(id) {
    const chosen = required(id);
    await refreshTasks.get(chosen);
    // Persist disconnection before deletion so a crash cannot select a different account.
    if (active === chosen) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeAtomic(selectionFile, JSON.stringify({ version: 1, id: null }), normalize_error);
      active = null;
    }
    // Legacy import must also be removed by an explicit deletion, or it reappears on restart.
    let legacyMatches = false;
    try {
      const data = openCredentials(await readFile(legacy, "utf8"), localApiKey);
      legacyMatches = keyOf(data.accountId) === chosen;
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
    await rm(pathOf(chosen), { force: true });
    if (legacyMatches) await rm(legacy, { force: true });
    accounts.delete(chosen);
    return status();
  }
  function peek(id) {
    const data = accounts.get(required(id));
    return { token: data.accessToken, accountId: data.accountId };
  }
  async function access(id) {
    const chosen = required(id), current = accounts.get(chosen);
    if (!current?.accessToken) throw Error("Codex OAuth login required");
    if (current.expiresAt > clock() + REFRESH_LEAD_MS)
      return { token: current.accessToken, accountId: current.accountId };
    let work = refreshTasks.get(chosen);
    if (!work) {
      work = (async () => {
        const response = await fetchImpl(CODEX.tokenUrl, { method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ client_id: CODEX.clientId, grant_type: "refresh_token",
            refresh_token: current.refreshToken }) });
        if (!response.ok) throw { source: "codex_gateway", operation: "refresh_oauth", type: "http_error",
          message: "Codex token refresh failed (HTTP " + response.status + ")",
          data: [{ status_code: response.status, api: "oauth/token", body_redacted: true }], causes: [] };
        let updated;
        try { updated = await response.json(); }
        catch {
          throw { source: "codex_gateway", operation: "refresh_oauth", type: "protocol_error",
            message: "Codex refresh returned invalid token JSON", data: [{ api: "JSON.parse",
              status_code: response.status, redacted_fields: ["body", "parse_message", "stack"] }], causes: [] };
        }
        if (!updated?.access_token) throw Error("Codex refresh returned no access token");
        const nextIdentity = getAccountId(updated.id_token) || current.accountId;
        if (nextIdentity !== current.accountId) throw Error("Codex refresh account identity mismatch");
        await persist(chosen, { ...current, accessToken: updated.access_token,
          refreshToken: updated.refresh_token || current.refreshToken,
          expiresAt: clock() + Number(updated.expires_in || 3600) * 1000 });
      })().finally(() => refreshTasks.delete(chosen));
      refreshTasks.set(chosen, work);
    }
    await work;
    return peek(chosen);
  }
  const operation = (name, fn) => async (...args) => {
    try { return await fn(...args); }
    catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: name }); }
  };
  return { load: operation("load_credentials", load), status,
    saveTokens: operation("save_tokens", saveTokens), selectAccount: operation("select_account", selectAccount),
    renameAccount: operation("rename_account", renameAccount), removeAccount: operation("remove_account", removeAccount),
    disconnectAccount: operation("disconnect_account", disconnectAccount),
    peek: id => {
      try { return peek(id); }
      catch (cause) { throw normalize_error(cause, { source: "codex_gateway", operation: "peek_credentials" }); }
    }, access: operation("access_credentials", access) };
}
