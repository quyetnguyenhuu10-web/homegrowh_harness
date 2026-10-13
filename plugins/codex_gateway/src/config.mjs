import { homedir } from "node:os";
import { join } from "node:path";

// Taken from 9Router Codex registry; may change with upstream revisions.
export const CODEX = Object.freeze({
  endpoint: "https://chatgpt.com/backend-api/codex/responses",
  authorizeUrl: "https://auth.openai.com/oauth/authorize",
  tokenUrl: "https://auth.openai.com/oauth/token",
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  scope: "openid profile email offline_access",
  callback: "http://localhost:1455/auth/callback",
  cliVersion: "0.159.0",
});

export const DEFAULT_PORT = 20128;
export const DEFAULT_DATA_DIR = join(homedir(), ".homegrowh", "codex-gateway");
