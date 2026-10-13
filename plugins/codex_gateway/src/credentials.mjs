import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { CODEX } from "./config.mjs";

const REFRESH_LEAD_MS = 600_000;

export function sealCredentials(credentials, secret) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(secret, salt, 32);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(credentials), "utf8"), cipher.final()]);
    return JSON.stringify({
      version: 1,
      salt: salt.toString("base64"), iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ciphertext: encrypted.toString("base64"),
    });
  } finally {
    key.fill(0);
  }
}

export function openCredentials(serialized, secret) {
  const payload = JSON.parse(serialized);
  if (payload.version !== 1) throw new Error("Unsupported encrypted credential format");
  const key = scryptSync(secret, Buffer.from(payload.salt, "base64"), 32);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, "base64")), decipher.final(),
    ]);
    try { return JSON.parse(plain.toString("utf8")); }
    finally { plain.fill(0); }
  } finally {
    key.fill(0);
  }
}

export function getAccountId(idToken) {
  if (typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return claims["https://api.openai.com/auth"]?.chatgpt_account_id || claims.account_id || null;
  } catch { return null; }
}

export function createCredentialManager({ localApiKey, dataDir, fetchImpl = fetch, clock = () => Date.now() }) {
  if (typeof localApiKey !== "string" || localApiKey.length < 32) {
    throw new Error("CODEX_GATEWAY_API_KEY must have at least 32 characters");
  }
  const filename = join(dataDir, "oauth.enc.json");
  let credentials = null;
  let refreshTask = null;

  async function persist(next) {
    const encrypted = sealCredentials(next, localApiKey);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const temp = filename + "." + randomBytes(8).toString("hex") + ".tmp";
    await writeFile(temp, encrypted, { mode: 0o600, flag: "wx" });
    try { await rename(temp, filename); }
    catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    credentials = next;
  }

  async function load() {
    try { credentials = openCredentials(await readFile(filename, "utf8"), localApiKey); }
    catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    return status();
  }

  function status() {
    return {
      connected: !!credentials?.accessToken,
      account_id: credentials?.accountId || null,
      expires_at: credentials?.expiresAt || null,
    };
  }

  async function saveTokens(tokens) {
    if (!tokens?.access_token || !tokens?.refresh_token) {
      throw new Error("OAuth response missing access_token or refresh_token");
    }
    const accountId = getAccountId(tokens.id_token) || credentials?.accountId;
    if (!accountId) throw new Error("ChatGPT account ID missing in OAuth id_token");
    await persist({
      accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
      accountId, expiresAt: clock() + Number(tokens.expires_in || 3600) * 1000,
    });
    return status();
  }

  async function access() {
    if (!credentials?.accessToken) throw new Error("Codex OAuth login required");
    if (credentials.expiresAt > clock() + REFRESH_LEAD_MS) {
      return { token: credentials.accessToken, accountId: credentials.accountId };
    }
    if (!refreshTask) {
      refreshTask = (async () => {
        const response = await fetchImpl(CODEX.tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_id: CODEX.clientId, grant_type: "refresh_token",
            refresh_token: credentials.refreshToken,
          }),
        });
        if (!response.ok) throw new Error("Codex token refresh failed (HTTP " + response.status + ")");
        const updated = await response.json();
        if (!updated?.access_token) throw new Error("Codex refresh returned no access token");
        await persist({
          accessToken: updated.access_token,
          refreshToken: updated.refresh_token || credentials.refreshToken,
          accountId: getAccountId(updated.id_token) || credentials.accountId,
          expiresAt: clock() + Number(updated.expires_in || 3600) * 1000,
        });
      })().finally(() => { refreshTask = null; });
    }
    await refreshTask;
    return { token: credentials.accessToken, accountId: credentials.accountId };
  }

  return { load, saveTokens, access, status };
}
