// @shared-leaf-reason: Loader, registry and service attach operation metadata to the same host-supplied canonical error port at each originating catch, preserving six-field causes and error reference identity.
// @shared-leaf-alternatives: Moving error capture to a remote Public catch would lose operation context; reimplementing normalization here would duplicate canonical error behavior. This shared helper accepts the actual injected port.
import type { HHError } from "./result.contract.js";
import type { ErrorPort } from "./error_port.contract.js";

export type { ErrorPort, ErrorContext } from "./error_port.contract.js";

/** Fail at the composition boundary, never silently install a second normalizer. */
export function requireErrorPort(port: ErrorPort): ErrorPort {
    if (port === null || typeof port !== "object"
        || typeof port.normalize_error !== "function"
        || typeof port.is_hh_error !== "function") {
        throw new TypeError("A canonical ErrorPort must be supplied by the owning application");
    }
    return port;
}

export function makeError(
    operation: string, type: string, message: string, data: unknown[] = [],
    causes: HHError[] = [],
): HHError {
    return { source: "plugin_loader", operation, type, message, data, causes };
}

/** Loader API context is a new semantic layer; the lower error stays intact. */
export function captureError(
    port: ErrorPort, operation: string, value: unknown, context: Record<string, unknown> = {},
): HHError {
    if (port.is_hh_error(value)) {
        if (Object.keys(context).length === 0
            || (value.source === "plugin_loader" && value.operation === operation
                && Object.entries(context).every(([key, entry]) => value.data.some((item) => {
                    if (typeof item !== "object" || item === null) return false;
                    const descriptor = Object.getOwnPropertyDescriptor(item, key);
                    return descriptor !== undefined && "value" in descriptor && Object.is(descriptor.value, entry);
                })))) {
            return value;
        }
        return makeError(operation, "dependency_error", "Plugin operation failed",
            [context], [value]);
    }
    return port.normalize_error(value, {
        source: "plugin_loader", operation,
        data: Object.keys(context).length === 0 ? [] : [context],
    });
}
