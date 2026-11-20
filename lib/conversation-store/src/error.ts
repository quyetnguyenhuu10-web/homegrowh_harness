/** Store-owned normalization at its public/SQLite boundary.
 * Kept inside this leaf library so persistence does not depend on upper layers.
 */

import type { HHError } from "./error.contract.js";
export type { HHError } from "./error.contract.js";
// Snapshot the intrinsic stringifier; error capture must not invoke a
// user-supplied function's shadowed .toString or dynamic code constructors.
const intrinsicFunctionSource: unknown = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => {}), "toString")?.value;
if (typeof intrinsicFunctionSource !== "function") throw new TypeError("Function source stringifier is unavailable");
const functionSource = (value: unknown): string => {
    const rendered: unknown = Reflect.apply(intrinsicFunctionSource, value, []);
    if (typeof rendered !== "string") throw new TypeError("Function source stringifier returned a non-string");
    return rendered;
};

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isError(value: unknown): value is HHError {
    return record(value)
        && Object.keys(value).length === 6
        && typeof value.source === "string"
        && typeof value.operation === "string"
        && typeof value.type === "string"
        && typeof value.message === "string"
        && Array.isArray(value.data)
        && Array.isArray(value.causes)
        && value.causes.every(isError);
}

function capture(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === "bigint") return { value_type: "bigint", value: value.toString() };
    if (typeof value === "number" && !Number.isFinite(value))
        return { value_type: "number", value: String(value) };
    if (value === null || typeof value === "string" || typeof value === "boolean"
        || typeof value === "number") return value;
    if (typeof value === "undefined") return { value_type: "undefined" };
    if (typeof value === "symbol") return {
        value_type: "symbol", description: value.description ?? null, key: Symbol.keyFor(value) ?? null,
    };
    if (typeof value === "function")
        return { value_type: "function", source: functionSource(value) };
    if (seen.has(value)) return { value_type: "circular_reference" };
    seen.add(value);
    try {
        if (Array.isArray(value)) return value.map(item => capture(item, seen));
        const output: Record<string, unknown> = {};
        for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
            output[key] = "value" in descriptor
                ? capture(descriptor.value, seen)
                : { value_type: "accessor" };
        }
        return output;
    } finally {
        seen.delete(value);
    }
}

/** Forward valid HHErrors verbatim and retain native exception metadata and causes. */
export function normalize_error(value: unknown, context: { source: string; operation: string }): HHError {
    if (isError(value)) return value;
    const error = {
        source: context.source, operation: context.operation,
        type: value instanceof SyntaxError ? "protocol_error" : "exception",
        message: typeof value === "string" ? value : "Thrown value",
        data: [] as unknown[], causes: [] as HHError[],
    };
    if (value instanceof Error) {
        error.message = value.message;
        const captured = capture(value, new WeakSet());
        const details: Record<string, unknown> = {
            ...(record(captured) ? captured : {}),
            name: value.name, message: value.message, stack: value.stack,
        };
        const raw = value as Error & { errno?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown[] };
        if (typeof raw.errno === "number" && typeof raw.syscall === "string") error.type = "system_error";
        delete details.cause;
        delete details.errors;
        error.data.push(details);
        if (raw.cause !== undefined) error.causes.push(normalize_error(raw.cause, context));
        if (value instanceof AggregateError)
            for (const cause of value.errors) error.causes.push(normalize_error(cause, context));
    } else {
        error.data.push(capture(value, new WeakSet()));
    }
    return error;
}
