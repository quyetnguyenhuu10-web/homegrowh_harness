/** Public loadAll result shape; loaded implementation records remain private. */
import type { PluginHandle } from "./plugin.js";
import type { PluginLoaderError } from "./result.contract.js";

export type PluginLoadAllResult = {
    /** Includes plugins registered before the first error. */
    plugins: PluginHandle[];
    error: PluginLoaderError | null;
};
