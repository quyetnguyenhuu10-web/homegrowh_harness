import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { AUTH } from "./config.mjs";

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const REFRESH_MARGIN_MS = 3 * 60 * 1000;

function random() { return randomBytes(32).toString("base64url"); }
function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function claimsOf(jwt) {
  if (typeof jwt !== "string" || jwt.split(".").length !== 3) throw new Error("Invalid ID token");
  return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
}
function tokenError(response, body, operation) {
  const error = new Error(`${operation} failed (HTTP ${response.status})`);
  error.status = response.status;
  try {
    const parsed = JSON.parse(body);
    error.code = typeof parsed.error === "string" ? parsed.error : parsed.error?.code ?? parsed.code;
    error.detail = parsed.error_description ?? parsed.error?.message ?? undefined;
  } catch { error.detail = body.slice(0, 2048); }
  return error;
}
function listen(server, port) {
  return new Promise((resolve, reject) => {
    const fail = (error) => { server.off("listening", ready); reject(error); };
    const ready = () => { server.off("error", fail); resolve(); };
    server.once("error", fail);
    server.once("listening", ready);
    server.listen(port, "127.0.0.1");
  });
}
function validCredential(token, clientId, nonce) {
  if (!token || typeof token.access_token !== "string" || !token.access_token ||
      typeof token.refresh_token !== "string" || !token.refresh_token ||
      typeof token.scope !== "string" ||
      !token.scope.split(/\s+/).includes(AUTH.requiredScope) ||
      !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new Error("ChatGPT OAuth did not grant a usable plan access/refresh token and required scope");
  }
  const claims = claimsOf(token.id_token);
  if (claims.iss !== "https://auth.openai.com" ||
      !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(clientId) ||
      !equal(claims.nonce, nonce) ||
      typeof claims.sub !== "string" || !claims.sub ||
      !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
    throw new Error("ChatGPT ID token issuer, audience, nonce, subject or expiration mismatch");
  }
  // ID token comes directly from the HTTPS PKCE token exchange. We validate
  // binding claims; this is not an independently verified JWT signature.
  return {
    clientId, accessToken: token.access_token, refreshToken: token.refresh_token,
    expiresAt: Date.now() + token.expires_in * 1000, scopes: token.scope.split(/\s+/),
    subject: claims.sub, email: claims["https://api.openai.com/profile"]?.email ?? claims.email ?? null,
    plan: claims["https://api.openai.com/auth"]?.chatgpt_plan_type ?? null,
  };
}

export function createOAuth({ store, fetchImpl = fetch, callbackPort = 1456, urls = AUTH, clock = () => Date.now() } = {}) {
  if (!store) throw new TypeError("OAuth credential store required");
  let data = null;
  let pending = null;
  let refreshing = null;
  let lastLoginError = null;

  async function init() {
    if (data) return;
    data = await store.load();
    if (!data) {
      data = { version: 1, hostId: randomUUID(), registration: null, credential: null };
      await store.save(data);
    }
  }
  async function persist(next) { await store.save(next); data = next; }
  function status() {
    const account = data?.credential;
    return {
      connected: !!account?.accessToken && account.scopes?.includes(AUTH.requiredScope),
      login_pending: !!pending, login_error: lastLoginError,
      email: account?.email ?? null, plan: account?.plan ?? null,
      expires_at: account?.expiresAt ?? null,
    };
  }

  async function exchange(code, clientId, verifier, redirectUri, nonce) {
    const response = await fetchImpl(urls.tokenUrl, {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier,
        redirect_uri: redirectUri, resource: AUTH.resource,
      }),
    });
    if (!response.ok) throw tokenError(response, await response.text(), "ChatGPT OAuth token exchange");
    return validCredential(await response.json(), clientId, nonce);
  }

  async function beginLogin() {
    await init();
    if (pending) return { authorize_url: pending.url, callback: pending.redirectUri };
    lastLoginError = null;
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = random();
    const nonce = random();
    let attempt;
    const server = createServer((req, res) => {
      const uri = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method !== "GET" || uri.pathname !== AUTH.callbackPath) {
        res.writeHead(404); res.end("Not found"); return;
      }
      if (!equal(uri.searchParams.get("state"), state)) {
        res.writeHead(400); res.end("Invalid OAuth state"); return;
      }
      // Browser callback and manual paste share exactly the same identity checks.
      void (async () => {
        try {
          await complete(uri.searchParams, attempt);
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("ChatGPT connected to Homegrowth Harness. You may close this tab.");
        } catch (error) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("ChatGPT sign-in failed: " + error.message);
        }
      })();
    });
    try {
      await listen(server, callbackPort);
    } catch (error) {
      if (error?.code !== "EADDRINUSE") throw error;
      const fallback = createServer(server.listeners("request")[0]);
      await listen(fallback, 0);
      return configure(fallback);
    }
    return configure(server);

    function configure(listener) {
      const redirectUri = `http://127.0.0.1:${listener.address().port}${AUTH.callbackPath}`;
      const existing = data.registration?.clientId;
      const params = {
        client_id: existing ?? AUTH.dynamicClientId,
        ...existing ? {} : { agent_name_hint: AUTH.agentNameHint },
        ext_agent_host_id: data.hostId,
        response_type: "code", redirect_uri: redirectUri, resource: AUTH.resource,
        scope: AUTH.scope, state, nonce,
        code_challenge: challenge, code_challenge_method: "S256",
      };
      const url = urls.authorizeUrl + "?" + new URLSearchParams(params).toString();
      const timer = setTimeout(() => finish(attempt, "ChatGPT login timed out"), LOGIN_TIMEOUT_MS);
      timer.unref();
      attempt = { server: listener, timer, redirectUri, url, verifier, nonce, state, processing: false };
      pending = attempt;
      return { authorize_url: url, callback: redirectUri };
    }
  }

  function finish(attempt, reason = null) {
    if (pending !== attempt) return;
    clearTimeout(attempt.timer);
    attempt.server.close();
    pending = null;
    if (reason) lastLoginError = reason;
  }
  async function complete(params, attempt) {
    if (!attempt || pending !== attempt || attempt.processing) throw new Error("Login attempt already completed");
    if (!equal(params.get("state"), attempt.state)) throw new Error("Invalid OAuth state");
    attempt.processing = true;
    try {
      if (params.has("error")) throw new Error("ChatGPT authorization declined: " + params.get("error"));
      const code = params.get("code");
      if (!code) throw new Error("ChatGPT authorization callback has no code");
      const issuedClientId = params.get("client_id") || data.registration?.clientId;
      if (!issuedClientId || issuedClientId === AUTH.dynamicClientId || !issuedClientId.startsWith("oaiapp_")) {
        throw new Error("ChatGPT authorization did not return a valid issued application client ID");
      }
      const credential = await exchange(code, issuedClientId, attempt.verifier, attempt.redirectUri, attempt.nonce);
      await persist({ ...data, registration: { clientId: issuedClientId }, credential });
      finish(attempt);
    } catch (error) {
      finish(attempt, error.message);
      throw error;
    }
  }
  async function submitCallback(uri) {
    if (!pending) throw new Error("No ChatGPT login in progress");
    const parsed = new URL(uri);
    if (parsed.origin + parsed.pathname !== pending.redirectUri) throw new Error("Pasted OAuth callback URL does not match this login");
    await complete(parsed.searchParams, pending);
    return status();
  }
  async function access() {
    await init();
    const current = data.credential;
    if (!current || !current.scopes?.includes(AUTH.requiredScope)) throw new Error("Sign in with ChatGPT and grant plan usage first");
    if (current.expiresAt > clock() + REFRESH_MARGIN_MS) return current.accessToken;
    if (!refreshing) {
      refreshing = (async () => {
        const response = await fetchImpl(urls.tokenUrl, {
          method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", client_id: current.clientId,
            refresh_token: current.refreshToken, resource: AUTH.resource }),
        });
        if (!response.ok) throw tokenError(response, await response.text(), "ChatGPT OAuth refresh");
        const body = await response.json();
        if (typeof body.access_token !== "string" || !body.access_token ||
            typeof body.refresh_token !== "string" || !body.refresh_token ||
            !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
          throw new Error("ChatGPT refresh response is missing rotated credentials");
        }
        const scopes = typeof body.scope === "string" ? body.scope.split(/\s+/) : current.scopes;
        if (!scopes.includes(AUTH.requiredScope)) throw new Error("ChatGPT refresh lost plan usage permission");
        if (data.credential !== current) throw new Error("ChatGPT authorization changed during refresh");
        await persist({ ...data, credential: { ...current, accessToken: body.access_token,
          refreshToken: body.refresh_token, expiresAt: clock() + body.expires_in * 1000, scopes } });
      })().finally(() => { refreshing = null; });
    }
    await refreshing;
    return data.credential.accessToken;
  }
  function cancelLogin() { if (pending) finish(pending, "ChatGPT login cancelled"); }
  return { init, status, beginLogin, submitCallback, access, cancelLogin };
}
