import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { CODEX, DEFAULT_DATA_DIR, DEFAULT_PORT } from "./config.mjs";
import { createCredentialManager } from "./credentials.mjs";
import { isResponsesLiteModel, toCodexRequest } from "./request.mjs";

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

function jsonReply(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  let size = 0;
  const pieces = [];
  for await (const piece of req) {
    size += piece.length;
    if (size > MAX_BODY) {
      const error = new Error("Request body is too large");
      error.status = 413;
      throw error;
    }
    pieces.push(piece);
  }
  try { return JSON.parse(Buffer.concat(pieces).toString("utf8")); }
  catch {
    const error = new Error("Invalid JSON request body");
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

export function createGateway({
  apiKey = process.env.CODEX_GATEWAY_API_KEY,
  port = DEFAULT_PORT,
  dataDir = process.env.CODEX_GATEWAY_DATA_DIR || DEFAULT_DATA_DIR,
  fetchImpl = fetch,
  credentialManager = null,
} = {}) {
  if (typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("CODEX_GATEWAY_API_KEY must have at least 32 characters");
  }
  const credentials = credentialManager || createCredentialManager({ localApiKey: apiKey, dataDir, fetchImpl });
  const gatewaySessionId = randomUUID();
  const activeRequests = new Set();
  let server = null;
  let login = null;

  async function forward(req, res) {
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once("close", onClose);
    activeRequests.add(abort);
    try {
      const payload = toCodexRequest(await readJson(req));
      const access = await credentials.access();
      const sessionId = payload.prompt_cache_key || gatewaySessionId;
      if (!payload.prompt_cache_key) payload.prompt_cache_key = sessionId;
      const headers = {
        Authorization: "Bearer " + access.token,
        "ChatGPT-Account-ID": access.accountId,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/" + CODEX.cliVersion,
        version: CODEX.cliVersion,
        session_id: sessionId,
      };
      if (isResponsesLiteModel(payload.model)) {
        headers["x-openai-internal-codex-responses-lite"] = "true";
      }
      const upstream = await fetchImpl(CODEX.endpoint, {
        method: "POST", headers, body: JSON.stringify(payload), signal: abort.signal,
      });
      const contentType = upstream.headers.get("content-type") || "application/json";
      res.writeHead(upstream.status, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (!upstream.body) {
        res.end();
        return;
      }
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) await once(res, "drain");
      }
      res.end();
    } catch (error) {
      if (res.destroyed || abort.signal.aborted) return;
      if (res.headersSent) { res.destroy(); return; }
      const status = error?.status
        || (error instanceof TypeError ? 400 : error?.message === "Codex OAuth login required" ? 503 : 502);
      const safeMessage = status === 400 || status === 413 || status === 503
        ? error.message : "Codex gateway failed to reach upstream or refresh credentials";
      jsonReply(res, status, { error: { message: safeMessage, type: "gateway_error" } });
    } finally {
      activeRequests.delete(abort);
      res.off("close", onClose);
    }
  }

  async function start() {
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
      if (req.method !== "POST" || req.url !== "/v1/responses") {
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
    if (!server) throw new Error("Start the gateway before OAuth login");
    if (login) return { authorize_url: login.url, callback: CODEX.callback };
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
        jsonReply(res, 400, { error: "OAuth login declined or missing code" });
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
        if (!response.ok) throw new Error("OAuth token exchange failed");
        await credentials.saveTokens(await response.json());
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Codex connected. You can return to the terminal.");
      } catch {
        jsonReply(res, 502, { error: "OAuth exchange or storage failed" });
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
    }, LOGIN_TIMEOUT_MS);
    timer.unref();
    login = { server: callback, url: authUrl, timer };
    return { authorize_url: login.url, callback: CODEX.callback };
  }

  async function stop() {
    if (login) {
      clearTimeout(login.timer);
      login.server.close();
      login = null;
    }
    for (const request of activeRequests) request.abort();
    if (!server) return;
    const existing = server;
    server = null;
    await new Promise((resolve, reject) => existing.close((error) => error ? reject(error) : resolve()));
  }

  return {
    start, beginLogin, stop, status: () => ({
      running: !!server,
      endpoint: server ? "http://127.0.0.1:" + server.address().port + "/v1/responses" : null,
      ...credentials.status(),
    }),
  };
}
