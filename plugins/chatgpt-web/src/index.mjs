import { createEngine } from "./engine.mjs";
import { createGateway } from "./gateway.mjs";
import { readProxyKey } from "./credential.mjs";
import { steroidsControl } from "./steroids-control.mjs";
import { extensionModels } from "./models.mjs";
import { openSetupPanel, closeSetupPanel, setupStatus, testProvider } from "./setup-panel.mjs";
import { connectSetupOffthread, disconnectSetupOffthread } from "./setup-connection.mjs";

const errors = [];
let gateway = null;
let engine = null;

function structuredError(operation, cause, seen = new WeakSet()) {
  if (cause && typeof cause === "object" &&
      ["source", "operation", "type", "message", "data", "causes"].every(key => key in cause)) {
    return cause;
  }
  if (cause && typeof cause === "object") {
    if (seen.has(cause)) {
      return { source: "chatgpt-web", operation, type: "exception",
        message: "Cyclic native error cause", data: [], causes: [] };
    }
    seen.add(cause);
  }
  const code = cause?.code;
  const nested = cause?.cause && typeof cause.cause === "object" && !seen.has(cause.cause)
    ? [structuredError("native_cause", cause.cause, seen)] : [];
  return { source: "chatgpt-web", operation,
    type: Number.isInteger(cause?.status) ? "http_error"
      : code || cause?.cause ? "transport_error"
      : cause instanceof TypeError ? "validation_error" : "exception",
    message: cause instanceof Error ? cause.message : String(cause),
    data: [{ ...(typeof code === "string" ? { code } : {}),
      ...(Number.isInteger(cause?.status) ? { status_code: cause.status } : {}),
      ...(typeof cause?.address === "string" ? { address: cause.address } : {}),
      ...(Number.isInteger(cause?.port) ? { port: cause.port } : {}) }],
    causes: nested };
}

export const plugin = {
  async invoke({ api, input = {} } = {}) {
    if (api === 5) return errors.splice(0);
    if (api === 13) return { value: extensionModels(), error: null };
    if (api === 14) return { pluginId: "chatgpt-web", entry: "panel.html" };
    if (api === 15) return openSetupPanel(input.instanceId, input.rendererOrigin);
    if (api === 16) return closeSetupPanel(input.instanceId);
    if (api === 17) return setupStatus();
    if (api === 18) return testProvider();
    if (api === 19) return connectSetupOffthread(input);
    if (api === 20) return disconnectSetupOffthread();
    const operation = ({ 1: "start", 2: "status", 3: "list_models", 4: "stop",
      6: "steroids_status", 7: "steroids_sessions", 8: "steroids_session_events",
      9: "steroids_send_input", 10: "steroids_session", 11: "steroids_inputs",
      12: "steroids_transport_status" })[api] ?? "invoke";
    try {
      switch (api) {
        case 1: {
          if (gateway) throw new Error("ChatGPT Web provider already started");
          const key = readProxyKey();
          if (!key) throw new Error("ChatGPT Web proxy key missing; run node plugins/chatgpt-web/src/prepare.mjs credential");
          const nextEngine = createEngine({ origin: input.engine_origin });
          const nextGateway = createGateway({ engine: nextEngine, localKey: key, port: input.port,
            enableMcpRelay: input.enable_mcp_relay === true });
          const status = await nextGateway.start();
          gateway = nextGateway;
          engine = nextEngine;
          return { value: status, error: null };
        }
        case 2: {
          if (!gateway) return { value: { running: false, endpoint: null, engine: null }, error: null };
          return { value: { ...gateway.status(), engine: await engine.health() }, error: null };
        }
        case 3: {
          if (!gateway) throw new Error("Start ChatGPT Web provider before discovering models");
          return { value: await engine.models(), error: null };
        }
        case 4: {
          if (gateway) { await gateway.stop(); gateway = null; engine = null; }
          return { value: { stopped: true }, error: null };
        }
        // The Chat On Steroids Control API is a distinct session authority.
        // These calls NEVER claim to execute tools in Harness Session V2.
        case 6: return { value: await steroidsControl.status(), error: null };
        case 7: return { value: await steroidsControl.sessions({ limit: input.limit }), error: null };
        case 8: return { value: await steroidsControl.sessionEvents(input.session_id,
          { from: input.from, limit: input.limit }), error: null };
        case 9: return { value: await steroidsControl.sendInput({ sessionId: input.session_id,
          text: input.text, allowExternalSend: input.allow_external_send === true }), error: null };
        case 10: return { value: await steroidsControl.session(input.session_id, { live: input.live === true }), error: null };
        case 11: return { value: await steroidsControl.inputs(), error: null };
        case 12: return { value: await steroidsControl.transportStatus({ inputId: input.input_id }), error: null };
        default: throw new TypeError("Unknown ChatGPT Web plugin API ID");
      }
    } catch (cause) {
      const error = structuredError(operation, cause);
      errors.push(error);
      return { value: null, error };
    }
  },
};
