import { isAbsolute } from "node:path";
import { is_hh_error, normalize_error } from "@hh/error-contract";
import { PluginRegistry } from "@hh/plugin";
import { serveProcessBuffer } from "@hh/plugin/process-buffer";

/** Actual managed extension process entry. Desktop owns the Node IPC process
 * and supplies canonical error functions to the reusable Plugin Loader.
 * Plugin modules are loaded only inside this process, never in the Host. */
const [manifestPath, ordering] = process.argv.slice(2);
if (typeof process.send !== "function" || !isAbsolute(manifestPath ?? "") ||
    (ordering !== "parallel" && ordering !== "serial")) {
  throw new Error("Managed plugin workers require Host IPC, an absolute manifest and ordering policy");
}

const loaded = await new PluginRegistry({ is_hh_error, normalize_error }).load(manifestPath);
if (loaded.error) throw new Error(`Managed plugin could not load: ${loaded.error.message}`);
const apis = new Map(loaded.value.apis.map(api => [api.id, api]));
serveProcessBuffer({
  async invoke({ api, input }) {
    const handler = apis.get(api);
    if (!handler) throw new Error(`Managed plugin API ${api} is not declared`);
    // The canonical Loader still owns schema validation, result and errors.
    return handler.invoke(input);
  },
}, { serial: ordering === "serial" });
