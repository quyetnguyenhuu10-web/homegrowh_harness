import { createGateway } from "./gateway.mjs";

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
    const operation = ({ 1: "start", 2: "begin_login", 3: "status", 4: "stop" })[request?.api] || "invoke";
    try {
      switch (request?.api) {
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
