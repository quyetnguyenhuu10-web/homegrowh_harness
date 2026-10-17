import type { HHError } from "./result.js";
import {
    is_hh_error, normalize_error,
} from "@hh/error-contract";

// Exact shared implementation; Loader owns only its semantic error wrapper.
export { is_hh_error, normalize_error } from "@hh/error-contract";
export type { ErrorContext } from "@hh/error-contract";

export function makeError(
    operation: string, type: string, message: string, data: unknown[] = [],
    causes: HHError[] = [],
): HHError {
    return { source: "plugin_loader", operation, type, message, data, causes };
}

/** Loader API context is a new semantic layer; the lower error stays intact. */
export function captureError(
    operation: string, value: unknown, context: Record<string, unknown> = {},
): HHError {
    if (is_hh_error(value)) {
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
    return normalize_error(value, {
        source: "plugin_loader", operation,
        data: Object.keys(context).length === 0 ? [] : [context],
    });
}
