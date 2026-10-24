import { createGateway } from "./gateway.mjs";
import { extensionModels } from "./models.mjs";
import { probeCodexGateway } from "./setup-service.mjs";
import { openCodexSetupPanel, closeCodexSetupPanel } from "./setup-panel.mjs";
import { setupStatus } from "./setup-status.mjs";
import { runCodexSetupAction } from "./setup-action.mjs";

const errors = [];
let gateway = null;

function errorOf(operation, cause) {
  return {
    source: "codex_gateway", operation,
    type: cause instanceof TypeError || cause instanceof RangeError ? "validation_error" : "system_error",
    message: cause instanceof Error ? cause.message : String(cause),
    data: [], causes: [],
  };
}

export const plugin = {
  async invoke(request) {
    if (request?.api === 5) return errors.splice(0);
    const operation = ({ 1: "start", 2: "begin_login", 3: "status", 4: "stop",
      13: "extension_models", 14: "describe", 15: "open", 16: "close",
      17: "setup_status", 18: "setup_key", 19: "setup_start",
      20: "setup_login", 21: "setup_stop", 22: "setup_test" })[request?.api] || "invoke";
    try {
      switch (request?.api) {
        case 13: return { value: extensionModels(), error: null };
        case 14: return { pluginId: "codex-gateway", entry: "panel.html" };
        case 15: return openCodexSetupPanel(request.input.instanceId, request.input.rendererOrigin);
        case 16: return closeCodexSetupPanel(request.input.instanceId);
        case 17: {
          const service = await setupStatus();
          return { ...service,
            ownedByPanel: gateway !== null, oauthPending: gateway?.status().login_pending === true };
        }
        case 18: return runCodexSetupAction("ensure-key");
        case 19: {
          const status = await probeCodexGateway();
          if (status.running)
            return { ...status, started: false, externallyManaged: gateway === null };
          if (gateway) throw new Error("Codex gateway state changed while starting");
          const apiKey = await runCodexSetupAction("local-key");
          if (!apiKey) throw new Error("Create the Codex local credential first");
          const next = createGateway({ apiKey });
          const value = await next.start();
          gateway = next;
          return { running: true, started: true, externallyManaged: false,
            connected: value.connected };
        }
        case 20: {
          if (!gateway)
            throw new Error("Existing Codex gateway is managed outside this panel. Keep the live process; for a fresh login use its original CLI or start from this panel when the port is free.");
          return gateway.beginLogin();
        }
        case 21: {
          if (!gateway) return { stopped: false, externallyManaged: true };
          await gateway.stop();
          gateway = null;
          return { stopped: true, externallyManaged: false };
        }
        case 22: return runCodexSetupAction("test");
        case 1: {
          if (gateway) throw new Error("Codex gateway already started");
          const next = createGateway({ port: request.input?.port });
          const value = await next.start();
          gateway = next;
          return { value, error: null };
        }
        case 2:
          if (!gateway) throw new Error("Start gateway first");
          return { value: await gateway.beginLogin(), error: null };
        case 3:
          return { value: gateway?.status() || { running: false, connected: false }, error: null };
        case 4:
          if (gateway) {
            await gateway.stop();
            gateway = null;
          }
          return { value: { stopped: true }, error: null };
        default:
          throw new TypeError("Unknown plugin API id");
      }
    } catch (cause) {
      const error = errorOf(operation, cause);
      errors.push(error);
      return { value: null, error };
    }
  },
};
