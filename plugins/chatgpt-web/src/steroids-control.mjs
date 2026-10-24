import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const SESSION_ID = /^[0-9a-z-]{8,64}$/;
const APP_API_PROTOCOL = 1;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

function error(operation, type, message, data = []) {
  return { source: "chatgpt-web", operation, type, message, data, causes: [] };
}

function controlHome() {
  const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  return join(appData, "chat-on-steroids", "control-api");
}

/**
 * A client for Chat On Steroids' own authenticated localhost Control API.
 * It never accesses the application's Electron IPC, tunnel, or credential store.
 * The server owns its session IDs; this is NOT a Session V2 tool executor.
 */
export class SteroidsControl {
  constructor({ home = controlHome(), fetchImpl = fetch, readFileImpl = readFile } = {}) {
    this.home = home;
    this.fetchImpl = fetchImpl;
    this.readFileImpl = readFileImpl;
  }

  async #connection() {
    let rawEndpoint;
    try { rawEndpoint = await this.readFileImpl(join(this.home, "endpoint.json"), "utf8"); }
    catch (cause) {
      if (cause?.code === "ENOENT") throw error("connect", "dependency_error",
        "Chat On Steroids Control API is disabled. Enable it using the application's Settings; the app must create control-api/endpoint.json itself.");
      throw error("connect", "system_error", "Cannot read Chat On Steroids endpoint.json",
        [{ code: cause?.code ?? null }]);
    }
    let endpoint;
    try { endpoint = JSON.parse(rawEndpoint); }
    catch { throw error("connect", "protocol_error", "Invalid Chat On Steroids endpoint.json"); }
    if (endpoint?.protocol !== APP_API_PROTOCOL || !Number.isInteger(endpoint.port)
      || endpoint.port < 1 || endpoint.port > 65535 || !Number.isSafeInteger(endpoint.pid)
      || endpoint.pid < 1) {
      throw error("connect", "protocol_error", "Chat On Steroids endpoint identity is invalid");
    }
    let token;
    try { token = (await this.readFileImpl(join(this.home, "token"), "utf8")).trim(); }
    catch (cause) { throw error("connect", "dependency_error", "Chat On Steroids Control API token is unavailable",
      [{ code: cause?.code ?? null }]); }
    if (!/^[A-Za-z0-9_-]{40,128}$/.test(token)) throw error("connect", "protocol_error",
      "Chat On Steroids Control API token has invalid format");
    return { origin: `http://127.0.0.1:${endpoint.port}`, endpoint, token };
  }

  async #request(operation, resource, { method = "GET", payload } = {}) {
    const { origin, endpoint, token } = await this.#connection();
    let response;
    try {
      response = await this.fetchImpl(origin + resource, {
        method, redirect: "error",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json",
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
        ...(method === "POST" ? { body: JSON.stringify(payload) } : {}),
      });
    } catch (cause) {
      throw error(operation, "transport_error", "Chat On Steroids Control API request failed",
        [{ cause: cause instanceof Error ? cause.message : String(cause), port: endpoint.port }]);
    }
    if (!response || typeof response.status !== "number") throw error(operation, "protocol_error",
      "Chat On Steroids Control API returned an invalid HTTP response");
    const len = Number(response.headers?.get("content-length") ?? 0);
    if (len > MAX_REPLY_BYTES) throw error(operation, "protocol_error", "Chat On Steroids response too large");
    let value;
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_REPLY_BYTES) throw error(operation, "protocol_error", "Chat On Steroids response too large");
    try { value = JSON.parse(text); }
    catch { throw error(operation, "protocol_error", "Chat On Steroids Control API returned non-JSON data",
      [{ status_code: response.status }]); }
    if (!response.ok) throw error(operation, "http_error", "Chat On Steroids rejected Control API request",
      [{ status_code: response.status, remote_error: typeof value?.error === "string" ? value.error : null }]);
    return value;
  }

  async status() {
    const status = await this.#request("status", "/v1/health");
    if (status?.ok !== true || status.protocol !== APP_API_PROTOCOL) throw error("status", "protocol_error",
      "Chat On Steroids Control API health/protocol mismatch");
    return { connected: true, protocol: status.protocol,
      actionsEnabled: status.actions?.enabled === true,
      routes: Array.isArray(status.routes) ? status.routes.filter(x => typeof x === "string") : [] };
  }

  /** Read-only diagnostics: never interpret a queued message as delivered. */
  async transportStatus({ inputId } = {}) {
    if (inputId !== undefined && (typeof inputId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/.test(inputId))) {
      throw error("transport_status", "validation_error", "Invalid Control API input ID");
    }
    const snapshot = await this.#request("transport_status", "/v1/status");
    if (!snapshot?.bridge || typeof snapshot.bridge !== "object"
      || !snapshot.connection || typeof snapshot.connection !== "object") {
      throw error("transport_status", "protocol_error", "Control API transport status is invalid");
    }
    const bridge = snapshot.bridge;
    const ready = bridge.running === true && bridge.paired === true && bridge.present === true;
    const result = {
      connection: snapshot.connection.state ?? null,
      browserBridge: {
        running: bridge.running === true,
        paired: bridge.paired === true,
        present: bridge.present === true,
        extensionVersion: bridge.extensionVersion ?? null,
        lastSeenAt: bridge.lastSeenAt ?? null,
      },
      deliveryReady: ready,
      blockingReason: !bridge.running ? "browser_bridge_stopped"
        : !bridge.paired ? "browser_bridge_unpaired"
          : !bridge.present ? "browser_extension_not_present" : null,
    };
    if (inputId !== undefined) {
      const values = await this.#request("transport_status", "/v1/inputs?limit=500");
      if (!Array.isArray(values?.inputs)) throw error("transport_status", "protocol_error",
        "Control API input queue is invalid");
      const row = values.inputs.find(entry => entry?.id === inputId);
      result.input = row ? {
        id: row.id, sessionId: row.sessionId ?? null,
        state: row.state ?? null, delivery: row.delivery ?? null,
        deliveredSessionId: row.deliveredSessionId ?? null,
      } : null;
      result.inputMayBeOutsidePage = row === undefined && Number(values.total) > values.inputs.length;
    }
    return result;
  }

  async sessions({ limit = 20 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw error("sessions", "validation_error", "limit must be 1..50");
    const value = await this.#request("sessions", `/v1/sessions?limit=${limit}`);
    if (!Array.isArray(value?.sessions)) throw error("sessions", "protocol_error", "Control API session list is invalid");
    return value;
  }

  async sessionEvents(sessionId, { from = 0, limit = 50 } = {}) {
    if (!SESSION_ID.test(sessionId ?? "") || !Number.isInteger(from) || from < 0 || from > 1e7
      || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw error("session_events", "validation_error", "Invalid session ID or event pagination");
    }
    const data = await this.#request("session_events", `/v1/sessions/${sessionId}/events?from=${from}&limit=${limit}`);
    if (!Array.isArray(data?.events)) throw error("session_events", "protocol_error", "Control API event stream is invalid");
    return data;
  }

  async session(sessionId, { live = false } = {}) {
    if (!SESSION_ID.test(sessionId ?? "") || typeof live !== "boolean")
      throw error("session", "validation_error", "Invalid Chat On Steroids session ID");
    const data = await this.#request("session", `/v1/sessions/${sessionId}${live ? "?live=1" : ""}`);
    if (!data?.session || data.session.id !== sessionId)
      throw error("session", "protocol_error", "Control API session identity mismatch");
    return data;
  }

  async inputs() {
    const data = await this.#request("inputs", "/v1/inputs");
    if (!data || typeof data !== "object" || !Array.isArray(data.inputs))
      throw error("inputs", "protocol_error", "Control API input queue is invalid");
    return data;
  }

  async sendInput({ sessionId, text, allowExternalSend = false, id = randomUUID() } = {}) {
    // Sending a COS message is a separate side effect, not a Harness tool approval.
    // The caller must opt in explicitly for EACH send.
    if (allowExternalSend !== true) throw error("send_input", "permission_denied", "Explicit external send approval is required");
    if (sessionId !== undefined && !SESSION_ID.test(sessionId)) throw error("send_input", "validation_error", "Invalid Chat On Steroids session ID");
    if (typeof text !== "string" || text.length > 64000 || !text.trim()) throw error("send_input", "validation_error", "Invalid message text");
    if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9-]{27,}$/.test(id)) throw error("send_input", "validation_error", "Invalid correlation ID");
    const status = await this.status();
    if (!status.actionsEnabled) throw error("send_input", "permission_denied", "Chat On Steroids Control API actions are disabled");
    return this.#request("send_input", "/v1/inputs", { method: "POST",
      payload: { id, ...(sessionId ? { sessionId } : {}), text } });
  }
}

export const steroidsControl = new SteroidsControl();
