import { homedir } from "node:os";
import { join } from "node:path";

// Sign in with ChatGPT: public OSS token-sharing route, NOT Codex CLI OAuth.
export const AUTH = Object.freeze({
  authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
  tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
  resource: "https://api.openai.com/v1",
  upstream: "https://api.openai.com/v1",
  dynamicClientId: "dynamic_agent_client",
  scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  requiredScope: "chatgpt.tokens.use.direct",
  callbackPath: "/auth/callback",
  agentNameHint: "Homegrowth Harness",
});

export const DEFAULT_PORT = 20129;
export const DEFAULT_DATA_DIR = join(homedir(), ".homegrowh", "chatgpt");
