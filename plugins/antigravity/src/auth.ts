import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";

const SOURCE = "antigravity";
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USER_INFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo";
const PROJECT_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const ONBOARD_URL = "https://cloudcode-pa.googleapis.com/v1internal:onboardUser";
// 9Router open-sse/providers/shared.js and appConstants.js: Antigravity IDE fingerprint.
export const ANTIGRAVITY_IDE_USER_AGENT = "antigravity/hub/2.24.0 darwin/arm64";
const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs"
];
const LOGIN_TIMEOUT_MS = 300_000;
export const REFRESH_LEAD_MS = 300_000;
const ID_PATTERN = /^[0-9a-f]{64}$/;
const VAULT_NAME = "accounts.enc.json";
const KEY_NAME = "vault.key.dpapi";
const AAD = Buffer.from("homegrowh-antigravity-accounts-v1", "utf8");

export type AuthError = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: AuthError[];
};

type Account = {
  id: string;
  email: string;
  name: string;
  projectId: string | null;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

type Vault = { version: 1; selected: string | null; accounts: Account[] };

type LoginFlow = {
  state: string;
  verifier: string;
  server: ReturnType<typeof createServer> | null;
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  accepted: boolean;
  redirectUri: string;
};

type ErrorDetails = {
  source?: string;
  operation?: string;
  type?: string;
  data?: unknown[];
  causes?: AuthError[];
  code?: string | number;
  errno?: number;
  syscall?: string;
  status?: number;
  signal?: string;
};

export type AuthManagerOptions = {
  dataDir: string;
  fetchImpl?: typeof fetch;
  clock?: () => number;
  sleepImpl?: (durationMs: number) => Promise<void>;
};

const errorOf = (
  operation: string, type: string, message: string,
  data: unknown[] = [], causes: AuthError[] = []
): AuthError => ({
  source: SOURCE, operation, type, message, data, causes
});

function asError(cause: unknown, operation: string): AuthError {
  const detail = cause as ErrorDetails | null;
  if (detail && typeof detail === "object" && typeof detail.source === "string" &&
      typeof detail.operation === "string" && typeof detail.type === "string" &&
      Array.isArray(detail.data) && Array.isArray(detail.causes)) return detail as AuthError;
  return errorOf(operation, "system_error", "Antigravity operation failed", [{
    api: detail?.syscall || detail?.code || null,
    code: detail?.code ?? null,
    errno: detail?.errno ?? null,
    redacted_fields: ["message", "stack", "stdout", "stderr", "body"]
  }]);
}

function requireValue(condition: unknown, operation: string, message: string): asserts condition {
  if (!condition) throw errorOf(operation, "validation_error", message);
}

function parseJson(text: string, operation: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw errorOf(operation, "protocol_error", "Invalid JSON response", [{
      api: "JSON.parse", body_redacted: true
    }]);
  }
}

function dpapi(mode: "protect" | "unprotect", bytes: Buffer): Buffer {
  if (process.platform !== "win32") {
    throw errorOf("dpapi_" + mode, "unsupported", "Windows DPAPI CurrentUser is required");
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    "try {",
    mode === "protect"
      ? "  $result = [Security.Cryptography.ProtectedData]::Protect($inputBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)"
      : "  $result = [Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "  try { [Console]::Out.Write([Convert]::ToBase64String($result)) }",
    "  finally { [Array]::Clear($result, 0, $result.Length) }",
    "} finally { [Array]::Clear($inputBytes, 0, $inputBytes.Length) }"
  ].join("\n");
  try {
    const output = execFileSync("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, encoding: "utf8", timeout: 15_000, maxBuffer: 4096,
        input: bytes.toString("base64")
      }).trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(output)) {
      throw errorOf("dpapi_" + mode, "protocol_error", "Invalid DPAPI output");
    }
    return Buffer.from(output, "base64");
  } catch (cause) {
    const detail = cause as ErrorDetails | null;
    if (detail?.source === SOURCE) throw cause;
    throw errorOf("dpapi_" + mode, "system_error", "Windows DPAPI operation failed", [{
      api: "powershell.exe/ProtectedData." + (mode === "protect" ? "Protect" : "Unprotect"),
      code: detail?.code ?? null, errno: detail?.errno ?? null,
      exit_code: detail?.status ?? null, signal: detail?.signal ?? null,
      redacted_fields: ["stdout", "stderr", "message", "output", "spawnargs"]
    }]);
  }
}

async function writeAtomic(path: string, content: string | Buffer): Promise<void> {
  const temporary = path + "." + randomBytes(8).toString("hex") + ".tmp";
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, path);
  } catch (cause) {
    try {
      await rm(temporary, { force: true });
    } catch (cleanup) {
      throw errorOf("write_vault", "dependency_error", "Atomic credential write and cleanup failed",
        [{ path }], [asError(cause, "rename_vault"), asError(cleanup, "remove_temporary_vault")]);
    }
    throw cause;
  }
}

function seal(value: Vault, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const plain = Buffer.from(JSON.stringify(value), "utf8");
  try {
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return JSON.stringify({
      version: 1, iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64")
    });
  } finally {
    plain.fill(0);
  }
}

function unseal(serialized: string, key: Buffer): Vault {
  const payload = parseJson(serialized, "read_vault") as {
    version?: number; iv?: string; tag?: string; ciphertext?: string
  };
  const valid = payload?.version === 1 &&
    ["iv", "tag", "ciphertext"].every((part) =>
      typeof payload[part as "iv" | "tag" | "ciphertext"] === "string" &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(payload[part as "iv" | "tag" | "ciphertext"] as string));
  requireValue(valid, "read_vault", "Unsupported encrypted credential format");
  const iv = Buffer.from(payload.iv!, "base64");
  const tag = Buffer.from(payload.tag!, "base64");
  requireValue(iv.length === 12 && tag.length === 16, "read_vault", "Invalid encrypted credential metadata");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext!, "base64")), decipher.final()
    ]);
    try {
      return parseJson(plain.toString("utf8"), "read_vault") as Vault;
    } finally {
      plain.fill(0);
    }
  } catch (cause) {
    if ((cause as ErrorDetails | null)?.source === SOURCE) throw cause;
    throw errorOf("read_vault", "protocol_error", "Credential authentication failed", [{
      api: "aes-256-gcm", body_redacted: true
    }]);
  }
}

function emailIdentity(email: string): string {
  return createHash("sha256").update(email.toLowerCase().trim(), "utf8").digest("hex");
}

function validateVault(vault: Vault): Map<string, Account> {
  requireValue(vault?.version === 1 && Array.isArray(vault.accounts) &&
    (vault.selected === null || typeof vault.selected === "string"),
    "read_vault", "Invalid encrypted account structure");
  const found = new Map<string, Account>();
  for (const item of vault.accounts) {
    requireValue(typeof item?.email === "string" && item.email.includes("@") &&
      item.id === emailIdentity(item.email) && !found.has(item.id) &&
      typeof item.accessToken === "string" && item.accessToken.length > 0 &&
      typeof item.refreshToken === "string" && item.refreshToken.length > 0 &&
      Number.isFinite(item.expiresAt) &&
      (item.projectId === null || typeof item.projectId === "string"),
      "read_vault", "Invalid encrypted account identity or token structure");
    found.set(item.id, item);
  }
  requireValue(vault.selected === null || (ID_PATTERN.test(vault.selected) && found.has(vault.selected)),
    "read_vault", "Encrypted account selection is invalid");
  return found;
}

function projectIdOf(payload: {
  cloudaicompanionProject?: string | { id?: string };
} | null): string | null {
  const project = payload?.cloudaicompanionProject;
  if (typeof project === "string" && project.trim()) return project.trim();
  if (project && typeof project === "object") {
    const nested = project.id;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return null;
}

export function createAuthManager({ dataDir, fetchImpl = fetch, clock = Date.now,
  sleepImpl = (durationMs) => new Promise<void>(resolve => setTimeout(resolve, durationMs))
}: AuthManagerOptions) {
  requireValue(typeof dataDir === "string" && isAbsolute(dataDir),
    "create_auth_manager", "dataDir must be an absolute path");
  requireValue(typeof fetchImpl === "function" && typeof clock === "function",
    "create_auth_manager", "fetchImpl and clock must be functions");
  const vaultPath = join(dataDir, VAULT_NAME);
  const keyPath = join(dataDir, KEY_NAME);
  async function oauthClient(): Promise<{clientId: string; clientSecret: string}> {
    const operation = "oauth_client_configuration";
    const envId = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
    const envSecret = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
    let value: {clientId?: unknown; clientSecret?: unknown} | null = null;
    if (envId !== undefined || envSecret !== undefined) {
      value = {clientId: envId, clientSecret: envSecret};
    } else {
      for (const path of [join(dataDir, "oauth.local.json"), new URL("../oauth.local.json", import.meta.url)]) {
        try {
          value = JSON.parse(await readFile(path, "utf8"));
          break;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException)?.code !== "ENOENT")
            throw errorOf(operation, "configuration_error", "Invalid local OAuth client configuration");
        }
      }
    }
    requireValue(value && typeof value.clientId === "string" && value.clientId.trim() &&
      typeof value.clientSecret === "string" && value.clientSecret.trim(),
      operation, "Configure Antigravity OAuth client in oauth.local.json or environment");
    return {clientId: value.clientId as string, clientSecret: value.clientSecret as string};
  }
  const accounts = new Map<string, Account>();
  const refreshJobs = new Map<string, Promise<void>>();
  const projectJobs = new Map<string, Promise<string | null>>();
  let key: Buffer | null = null;
  let selected: string | null = null;
  let loaded = false;
  let disposed = false;
  let beginning = false;
  let pending: LoginFlow | null = null;
  let lastLoginError: AuthError | null = null;
  let persistQueue: Promise<void> = Promise.resolve();
  const loginListeners = new Set<(id: string) => void>();

  function ensureOpen(operation: string): void {
    requireValue(!disposed, operation, "Antigravity auth manager is closed");
  }

  async function getKey(create = false): Promise<Buffer> {
    if (key) return key;
    try {
      const protectedKey = await readFile(keyPath);
      const unprotected = dpapi("unprotect", protectedKey);
      requireValue(unprotected.length === 32, "read_vault", "DPAPI key has invalid length");
      key = unprotected;
      return key;
    } catch (cause) {
      if (!create || (cause as ErrorDetails | null)?.code !== "ENOENT") throw cause;
    }
    const nextKey = randomBytes(32);
    try {
      const protectedKey = dpapi("protect", nextKey);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeAtomic(keyPath, protectedKey);
      key = Buffer.from(nextKey);
      return key;
    } finally {
      nextKey.fill(0);
    }
  }

  async function load() {
    ensureOpen("load");
    if (loaded) return status();
    let encrypted;
    try {
      encrypted = await readFile(vaultPath, "utf8");
    } catch (cause) {
      if ((cause as ErrorDetails | null)?.code !== "ENOENT") throw cause;
      loaded = true;
      return status();
    }
    // A missing/unreadable DPAPI key must never silently replace an existing vault.
    const vault = unseal(encrypted, await getKey(false));
    const found = validateVault(vault);
    for (const [id, item] of found) accounts.set(id, item);
    selected = vault.selected;
    loaded = true;
    return status();
  }

  function status() {
    return {
      connected: selected !== null && accounts.has(selected),
      activeAccountId: selected,
      selectedAccountId: selected,
      hasCredentials: selected !== null && accounts.has(selected),
      login_pending: pending !== null,
      pendingLogin: pending !== null,
      lastLoginError,
      accounts: [...accounts.values()].map((item) => ({
        id: item.id, accountId: item.id, email: item.email,
        label: item.name || item.email,
        projectId: item.projectId,
        projectReady: Boolean(item.projectId),
        selected: selected === item.id,
        hasCredentials: Boolean(item.accessToken),
        expiresAt: item.expiresAt
      }))
    };
  }

  async function persist(): Promise<void> {
    const save = async () => {
      ensureOpen("write_vault");
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const activeKey = await getKey(true);
      await writeAtomic(vaultPath, seal({
        version: 1, selected, accounts: [...accounts.values()]
      }, activeKey));
    };
    const operation = persistQueue.then(save);
    persistQueue = operation.catch(() => {});
    return operation;
  }

  async function requestJson(url: string, options: RequestInit, operation: string): Promise<any> {
    let response;
    try {
      response = await fetchImpl(url, options);
    } catch (cause) {
      const detail = cause as ErrorDetails | null;
      throw errorOf(operation, "system_error", "Antigravity upstream connection failed", [{
        api: url.split("/").slice(2, 3)[0],
        code: detail?.code ?? null, errno: detail?.errno ?? null,
        redacted_fields: ["message", "stack", "body", "url"]
      }]);
    }
    if (!response?.ok) throw errorOf(operation, "http_error",
      "Antigravity upstream rejected request", [{
        api: url.split("/").slice(2, 3)[0],
        status_code: response?.status ?? null, body_redacted: true
      }]);
    try {
      return await response.json();
    } catch {
      throw errorOf(operation, "protocol_error", "Antigravity upstream returned invalid JSON",
        [{ status_code: response.status, body_redacted: true }]);
    }
  }

  async function getProfile(token: string): Promise<{ email: string; name: string }> {
    const profile = await requestJson(USER_INFO_URL, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" }
    }, "google_user_info");
    requireValue(typeof profile?.email === "string" && profile.email.includes("@") &&
      profile.verified_email !== false, "google_user_info",
      "Google did not return a verified email");
    return { email: profile.email.toLowerCase().trim(),
      name: typeof profile.name === "string" ? profile.name : "" };
  }

  const platform = process.platform === "win32" ? 5 :
    process.platform === "darwin" ? (process.arch === "arm64" ? 2 : 1) :
    process.platform === "linux" ? (process.arch === "arm64" ? 4 : 3) : 0;
  const metadata = { ideType: 9, platform, pluginType: 2 };
  const codeAssistHeaders = (token: string, fromOAuthLogin = false) => ({
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
    ...(fromOAuthLogin ? { "x-request-source": "local" } : {})
  });

  async function loadProject(token: string, fromOAuthLogin = false):
      Promise<{ projectId: string | null; tierId: string }> {
    const result = await requestJson(PROJECT_URL, {
      method: "POST", headers: codeAssistHeaders(token, fromOAuthLogin),
      body: JSON.stringify({ metadata })
    }, "load_code_assist");
    let tierId = "legacy-tier";
    if (Array.isArray(result?.allowedTiers)) {
      for (const tier of result.allowedTiers) {
        if (tier?.isDefault === true && typeof tier.id === "string" && tier.id.trim()) {
          tierId = tier.id.trim();
          break;
        }
      }
    }
    return { projectId: projectIdOf(result), tierId };
  }

  // 9Router's lazy projectId service: two attempts, each 30s max, with 12s+jitter polling.
  async function onboardMissingProject(token: string, tierId: string): Promise<string | null> {
    const maxAttempts = Number(process.env.ONBOARD_MAX_ATTEMPTS) || 2;
    const retryDelay = Number(process.env.ONBOARD_RETRY_DELAY_MS) || 12_000;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (disposed) return null;
      try {
        const result = await requestJson(ONBOARD_URL, {
          method: "POST", headers: codeAssistHeaders(token),
          body: JSON.stringify({ tierId, metadata }),
          signal: AbortSignal.timeout(30_000)
        }, "onboard_user");
        if (result?.done === true) {
          const projectId = projectIdOf(result.response ?? null);
          if (projectId) return projectId;
          throw errorOf("onboard_user", "protocol_error",
            "Code Assist onboarding completed without a project ID");
        }
        await sleepImpl(retryDelay + Math.floor(Math.random() * 5000));
      } catch {
        // 9Router's projectId service returns null after exhausted attempts.
        if (attempt === maxAttempts) return null;
        await sleepImpl(retryDelay + Math.floor(Math.random() * 5000));
      }
    }
    return null;
  }

  // 9Router OAuth postExchange starts onboarding (10 polls at 5s) when load
  // already supplied a project. It does not block token persistence.
  function onboardAfterLogin(token: string, tierId: string): void {
    void (async () => {
      for (let attempt = 0; attempt < 10 && !disposed; attempt++) {
        try {
          const response = await fetchImpl(ONBOARD_URL, {
            method: "POST", headers: codeAssistHeaders(token, true),
            body: JSON.stringify({ tierId, metadata })
          });
          if (response.ok && (await response.json())?.done === true) break;
        } catch {
          break;
        }
        if (!disposed) await sleepImpl(5_000);
      }
    })().catch(() => {});
  }

  async function resolveMissingProject(id: string, token: string): Promise<string | null> {
    let task = projectJobs.get(id);
    if (!task) {
      task = (async () => {
        try {
          const loaded = await loadProject(token);
          const projectId = loaded.projectId || await onboardMissingProject(token, loaded.tierId);
          if (projectId && !disposed) {
            const previous = accounts.get(id);
            if (previous && previous.accessToken === token) {
              accounts.set(id, { ...previous, projectId });
              try {
                await persist();
              } catch (cause) {
                accounts.set(id, previous);
                throw cause;
              }
            }
          }
          return projectId;
        } catch {
          // 9Router permits the executor to generate a project ID when
          // discovery/onboarding fails; do not fail the gateway request here.
          return null;
        }
      })().finally(() => projectJobs.delete(id));
      projectJobs.set(id, task);
    }
    return task;
  }

  async function exchange(form: Record<string, string>, operation: string): Promise<any> {
    const client = await oauthClient();
    return requestJson(TOKEN_URL, {
      method: "POST", headers: {
        "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json"
      },
      body: new URLSearchParams({
        client_id: client.clientId, client_secret: client.clientSecret, ...form
      }).toString()
    }, operation);
  }

  async function completeLogin(flow: LoginFlow, code: string): Promise<void> {
    const tokens = await exchange({
      grant_type: "authorization_code",
      code, code_verifier: flow.verifier, redirect_uri: flow.redirectUri
    }, "exchange_oauth_code");
    requireValue(typeof tokens?.access_token === "string" && tokens.access_token.length > 0 &&
      typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0 &&
      Number.isFinite(Number(tokens.expires_in)) && Number(tokens.expires_in) > 0,
      "exchange_oauth_code", "Google OAuth response lacks required credentials");
    const profile = await getProfile(tokens.access_token);
    // 9Router's OAuth postExchange stores the account even if project
    // discovery fails; the chat handler tries again lazily.
    let projectId: string | null = null;
    let tierId = "legacy-tier";
    try {
      ({ projectId, tierId } = await loadProject(tokens.access_token, true));
    } catch {
      // Project discovery is retried by resolveMissingProject on first request.
    }
    if (flow.cancelled || disposed) return;
    const id = emailIdentity(profile.email);
    const previous = accounts.get(id);
    const next = {
      id, email: profile.email, name: profile.name || previous?.name || "",
      projectId, accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: clock() + Number(tokens.expires_in) * 1000
    };
    accounts.set(id, next);
    try {
      await persist();
    } catch (cause) {
      if (previous) accounts.set(id, previous);
      else accounts.delete(id);
      throw cause;
    }
    if (projectId) onboardAfterLogin(tokens.access_token, tierId);
    for (const notify of loginListeners) notify(id);
  }

  function endFlow(flow: LoginFlow, failure: AuthError | null = null): void {
    if (flow.cancelled) return;
    flow.cancelled = true;
    if (flow.timer) clearTimeout(flow.timer);
    if (pending === flow) {
      pending = null;
      lastLoginError = failure;
    }
    flow.server?.close();
  }

  async function beginLogin() {
    await load();
    ensureOpen("begin_login");
    const client = await oauthClient();
    requireValue(!pending && !beginning, "begin_login", "Google OAuth login is already pending");
    beginning = true;
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const flow: LoginFlow = {
      state, verifier, server: null, timer: null, cancelled: false,
      accepted: false, redirectUri: ""
    };
    const server = createServer((request, response) => {
      const send = (statusCode: number, message: string) => {
        response.writeHead(statusCode, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"
        });
        response.end(message);
      };
      if (request.method !== "GET" || !request.url?.startsWith("/oauth/callback?")) {
        send(404, "Not found");
        return;
      }
      const callback = new URL(request.url, "http://127.0.0.1");
      const incoming = callback.searchParams.get("state") || "";
      const left = Buffer.from(incoming, "utf8");
      const right = Buffer.from(flow.state, "utf8");
      if (!left.length || left.length !== right.length || !timingSafeEqual(left, right)) {
        send(400, "Invalid OAuth state");
        return;
      }
      if (flow.cancelled || pending !== flow || flow.accepted) {
        send(410, "OAuth login has expired");
        return;
      }
      flow.accepted = true;
      const code = callback.searchParams.get("code");
      const oauthError = callback.searchParams.get("error");
      if (oauthError || !code) {
        send(400, "Google OAuth authorization was not completed");
        endFlow(flow, errorOf("oauth_callback", "authorization_error",
          "Google OAuth authorization was denied or incomplete",
          [{ api: "oauth_callback", body_redacted: true }]));
        return;
      }
      send(200, "Authorization received. You may return to Homegrowh.");
      void completeLogin(flow, code).then(
        () => endFlow(flow),
        (cause) => endFlow(flow, asError(cause, "oauth_callback"))
      );
    });
    flow.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      ensureOpen("begin_login");
      const address = server.address();
      requireValue(address && typeof address !== "string",
        "begin_login", "Loopback callback listener was not assigned a port");
      flow.redirectUri = "http://127.0.0.1:" + address.port + "/oauth/callback";
      flow.timer = setTimeout(() => endFlow(flow, errorOf("oauth_callback", "timeout",
        "Google OAuth login timed out")), LOGIN_TIMEOUT_MS);
      (flow.timer as unknown as { unref?: () => void }).unref?.();
      pending = flow;
      lastLoginError = null;
      const url = new URL(AUTHORIZE_URL);
      url.search = new URLSearchParams({
        client_id: client.clientId, redirect_uri: flow.redirectUri,
        response_type: "code", scope: SCOPES.join(" "),
        access_type: "offline", prompt: "consent select_account",
        code_challenge: challenge, code_challenge_method: "S256", state
      }).toString();
      return { authorize_url: url.toString(), redirect_uri: flow.redirectUri,
        expires_at: clock() + LOGIN_TIMEOUT_MS };
    } catch (cause) {
      if (pending === flow) endFlow(flow);
      else if (server.listening) server.close();
      throw cause;
    } finally {
      beginning = false;
    }
  }

  function requireAccount(id?: string | null): string {
    const chosen = id ?? selected;
    requireValue(typeof chosen === "string" && ID_PATTERN.test(chosen) && accounts.has(chosen),
      "access_account", "Select a stored Antigravity account");
    return chosen;
  }

  async function select(id: string) {
    await load();
    ensureOpen("select_account");
    const chosen = requireAccount(id);
    requireValue(id != null, "select_account", "An explicit account ID is required");
    const before = selected;
    selected = chosen;
    try {
      await persist();
    } catch (cause) {
      selected = before;
      throw cause;
    }
    return status();
  }

  async function disconnect() {
    await load();
    ensureOpen("disconnect_account");
    const before = selected;
    selected = null;
    try {
      await persist();
    } catch (cause) {
      selected = before;
      throw cause;
    }
    return status();
  }

  async function remove(id: string) {
    await load();
    ensureOpen("remove_account");
    requireValue(id != null, "remove_account", "An explicit account ID is required");
    const chosen = requireAccount(id);
    await refreshJobs.get(chosen);
    await projectJobs.get(chosen);
    const previous = accounts.get(chosen);
    requireValue(previous !== undefined, "remove_account", "Antigravity account is unavailable");
    const before = selected;
    accounts.delete(chosen);
    if (selected === chosen) selected = null;
    try {
      await persist();
    } catch (cause) {
      accounts.set(chosen, previous);
      selected = before;
      throw cause;
    }
    return status();
  }

  async function access(id?: string) {
    await load();
    ensureOpen("access_account");
    const chosen = requireAccount(id);
    const original = accounts.get(chosen);
    requireValue(original !== undefined, "access_account", "Antigravity account is unavailable");
    if (original.expiresAt <= clock() + REFRESH_LEAD_MS) {
      let task = refreshJobs.get(chosen);
      if (!task) {
        task = (async () => {
          const tokens = await exchange({
            grant_type: "refresh_token", refresh_token: original.refreshToken
          }, "refresh_oauth");
          requireValue(typeof tokens?.access_token === "string" && tokens.access_token.length > 0 &&
            Number.isFinite(Number(tokens.expires_in)) && Number(tokens.expires_in) > 0,
            "refresh_oauth", "Google OAuth refresh response lacks credentials");
          const profile = await getProfile(tokens.access_token);
          requireValue(emailIdentity(profile.email) === chosen, "refresh_oauth",
            "Google OAuth refresh returned another account identity");
          const updated = {
            ...original, accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token || original.refreshToken,
            expiresAt: clock() + Number(tokens.expires_in) * 1000
          };
          const current = accounts.get(chosen);
          requireValue(current !== undefined, "refresh_oauth", "Account was removed during refresh");
          accounts.set(chosen, updated);
          try {
            await persist();
          } catch (cause) {
            accounts.set(chosen, current);
            throw cause;
          }
        })().finally(() => refreshJobs.delete(chosen));
        refreshJobs.set(chosen, task);
      }
      await task;
    }
    let account = accounts.get(chosen);
    requireValue(account !== undefined, "access_account", "Antigravity account is unavailable");
    if (!account.projectId) {
      await resolveMissingProject(chosen, account.accessToken);
      account = accounts.get(chosen);
      requireValue(account !== undefined, "access_account", "Antigravity account is unavailable");
    }
    return { token: account.accessToken, projectId: account.projectId, accountId: chosen,
      expiresAt: account.expiresAt };
  }

  async function close() {
    if (disposed) return;
    if (pending) endFlow(pending);
    disposed = true;
    await persistQueue;
    key?.fill(0);
    key = null;
    accounts.clear();
    loginListeners.clear();
    selected = null;
  }

  function operation<Args extends unknown[], Result>(
    name: string, task: (...args: Args) => Promise<Result>
  ): (...args: Args) => Promise<Result> {
    return async (...args: Args) => {
      try {
        return await task(...args);
      } catch (cause) {
        throw asError(cause, name);
      }
    };
  }
  return {
    load: operation("load", load), status,
    beginLogin: operation("begin_login", beginLogin),
    select: operation("select_account", select),
    disconnect: operation("disconnect_account", disconnect),
    remove: operation("remove_account", remove),
    access: operation("access_account", access),
    onLoginSaved(listener: (id: string) => void) {
      loginListeners.add(listener);
      return () => { loginListeners.delete(listener); };
    },
    current: () => status().accounts.find((account) => account.selected) ?? null,
    close: operation("close", close)
  };
}
