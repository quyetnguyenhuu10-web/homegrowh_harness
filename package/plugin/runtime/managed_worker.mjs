import { isAbsolute } from "node:path";
import { PluginRegistry } from "../dist/index.js";
import { serveProcessBuffer } from "./process_buffer.mjs";

// Started by the Desktop Host, never by a plugin. The Host supplies the exact
// manifest and ordering policy from extension.toml; the actual plugin module
// and all of its side effects are loaded exclusively in this child process.
const [manifestPath, ordering] = process.argv.slice(2);
if (typeof process.send !== "function" || !isAbsolute(manifestPath ?? "") ||
    (ordering !== "parallel" && ordering !== "serial")) {
  throw new Error("Managed plugin workers require Host IPC, an absolute manifest and ordering policy");
}

const loaded = await new PluginRegistry().load(manifestPath);
if (loaded.error) throw new Error(`Managed plugin could not load: ${loaded.error.message}`);
const apis = new Map(loaded.value.apis.map(api => [api.id, api]));
serveProcessBuffer({
  async invoke({ api, input }) {
    const handler = apis.get(api);
    if (!handler) throw new Error(`Managed plugin API ${api} is not declared`);
    // The loader owns input/output validation and PluginResult normalization.
    return handler.invoke(input);
  },
}, { serial: ordering === "serial" });
