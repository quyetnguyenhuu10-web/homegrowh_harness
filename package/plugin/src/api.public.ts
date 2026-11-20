/**
 * Canonical Plugin Loader API composition. The runtime implementation owners
 * remain loader/registry, Result and error primitives; this one Public module
 * binds those operations into the outward-facing Loader capability without
 * cloning errors, state, or function identities.
 */
import { PluginRegistry } from "./loader/registry.js";
import { createPluginService } from "./service/service.js";
import { PluginErrorQueue } from "./result.js";
import { requireErrorPort } from "./error.shared_leaf.js";
import type { ErrorContext, ErrorPort } from "./error_port.contract.js";

export { PluginRegistry, createPluginService, PluginErrorQueue };
export { get_error } from "./result.js";
export type { ErrorContext, ErrorPort } from "./error_port.contract.js";

/**
 * One actual resident composition: the same canonical function objects from
 * the host are used for all registry errors, services and result queues.
 */
export function createPluginRuntime(errorPort: ErrorPort, apiVersion = 1) {
    const canonical = requireErrorPort(errorPort);
    const registry = new PluginRegistry(canonical, apiVersion);
    return {
        registry,
        // Identity is not emulated: the host's exact canonical functions are returned.
        normalize_error: canonical.normalize_error,
        is_hh_error: canonical.is_hh_error,
        createPluginService: (directory: string) => createPluginService(directory, registry, canonical),
        createErrorQueue: (context?: ErrorContext) => new PluginErrorQueue(canonical, context),
    };
}
