import { DEFAULT_ENGINE_URL, loopbackOrigin } from "./config.mjs";

export function createEngine({ origin = DEFAULT_ENGINE_URL, fetchImpl = fetch } = {}) {
  const url = loopbackOrigin(origin);
  async function health() {
    const response = await fetchImpl(url + "/healthz", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw Object.assign(new Error("ChatGPT Web engine health returned HTTP " + response.status), { status: response.status });
    const body = await response.json();
    if (body?.service !== "codex-chatgpt-web" || body?.status !== "ok" ||
        (body.mode !== "browser-only" && body.mode !== "full") || body.accepting_turns !== true) {
      throw new Error("Endpoint is not a ready codex-chatgpt-web engine");
    }
    return {
      version: String(body.version), mode: body.mode,
      active_http_turns: body.active_http_turns ?? null,
      active_browser_turns: body.active_browser_turns ?? null,
    };
  }
  async function models() {
    const response = await fetchImpl(url + "/v1/models");
    if (!response.ok) throw Object.assign(new Error("ChatGPT Web model discovery failed (HTTP " + response.status + ")"), { status: response.status });
    const body = await response.json();
    if (!Array.isArray(body?.data)) throw new Error("Invalid ChatGPT Web model catalog");
    return body.data.filter(item => typeof item?.id === "string" && item.id.startsWith("chatgpt-web/"));
  }
  return { origin: url, health, models };
}
