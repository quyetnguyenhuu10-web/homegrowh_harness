import { createStore } from "./storage.mjs";
import { createOAuth } from "./oauth.mjs";
import { createGateway } from "./gateway.mjs";
import { DEFAULT_DATA_DIR } from "./config.mjs";
import { readLocalKey } from "./local-key.mjs";

const errors = [];
let gateway = null;

function hhError(operation, cause) {
  if (cause && typeof cause === "object" && ["source", "operation", "type", "message", "data", "causes"].every(k => k in cause)) return cause;
  return { source: "chatgpt", operation,
    type: cause instanceof TypeError ? "validation_error" : cause?.status ? "http_error" : "system_error",
    message: cause instanceof Error ? cause.message : String(cause),
    data: [{ ...(cause?.code ? { code: cause.code } : {}),
      ...(cause?.status ? { status_code: cause.status } : {}),
      ...(cause?.detail ? { detail: cause.detail } : {}) }], causes: [] };
}
export const plugin = {
  async invoke(request) {
    if (request?.api === 5) return errors.splice(0);
    const operation = ({ 1: "start", 2: "begin_login", 3: "status", 4: "stop", 6: "submit_callback" })[request?.api] || "invoke";
    try {
      switch (request?.api) {
        case 1: {
          if (gateway) throw new Error("ChatGPT gateway already running");
          const apiKey = readLocalKey() ?? process.env.CHATGPT_LOCAL_KEY;
          const auth = createOAuth({ store: createStore(DEFAULT_DATA_DIR) });
          const next = createGateway({ apiKey, auth, port: request.input?.port });
          const value = await next.start();
          gateway = next;
          return { value, error: null };
        }
        case 2:
          if (!gateway) throw new Error("ChatGPT gateway must be started before login");
          return { value: await gateway.beginLogin(), error: null };
        case 3:
          return { value: gateway?.status() ?? { running: false, connected: false }, error: null };
        case 4:
          if (gateway) { await gateway.stop(); gateway = null; }
          return { value: { stopped: true }, error: null };
        case 6:
          if (!gateway) throw new Error("ChatGPT gateway must be started before callback");
          return { value: await gateway.submitCallback(request.input?.url), error: null };
        default: throw new TypeError("Unknown ChatGPT plugin API ID");
      }
    } catch (cause) {
      const error = hhError(operation, cause);
      errors.push(error);
      return { value: null, error };
    }
  },
};
