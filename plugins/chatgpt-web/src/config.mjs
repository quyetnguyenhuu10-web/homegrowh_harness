import { join } from "node:path";
import { homedir } from "node:os";

// The upstream engine is an unofficial browser-based adapter, NOT Codex OAuth.
// Installation, browser profile and model permissions belong to that engine.
export const DEFAULT_ENGINE_URL = "http://127.0.0.1:17841";
export const DEFAULT_PORT = 20130;
export const DEFAULT_HOME = join(homedir(), ".homegrowh", "chatgpt-web");
export const CREDENTIAL_ID = "chatgpt-web/local";
export const WEB_PREFIX = "chatgpt-web/";
export const ENGINE_VERSION = "v6.1.12";
export const ENGINE_SOURCE = "https://github.com/miuuyy/codex-chatgpt-web.git";

export function loopbackOrigin(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" || parsed.username || parsed.password ||
      (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") ||
      parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new TypeError("ChatGPT Web engine URL must be a plain loopback HTTP origin");
  }
  return parsed.origin;
}
