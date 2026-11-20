/**
 * Canonical authored process-neutral HHError implementation.
 * This module has no Host, Session, Plugin, UI or platform dependencies.
 * Plugin Loader and Host both import these exact functions; do not clone them.
 */
export type HHError = {
    source: string;
    operation: string;
    type: string;
    message: string;
    data: unknown[];
    causes: HHError[];
};
export type ErrorContext = { source: string; operation: string; data?: unknown[] };

const fields = ["source", "operation", "type", "message", "data", "causes"];
// Snapshot the intrinsic once: errors cannot override its receiver with an
// own toString getter, and normalization never needs the dynamic constructor.
const intrinsicFunctionSource = Object.getPrototypeOf(() => {}).toString;
const functionSource = (value: object): string => Reflect.apply(intrinsicFunctionSource, value, []);

/** Preserve non-JSON values with explicit types instead of dropping/coercing them. */
export function encodeValue(value: unknown, references = new WeakMap<object, string>(), location = "$"): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : { value_type: "number", value: String(value) };
    }
    if (typeof value === "undefined") return { value_type: "undefined" };
    if (typeof value === "bigint") return { value_type: "bigint", value: value.toString() };
    if (typeof value === "symbol") {
        return { value_type: "symbol", description: value.description ?? null, key: Symbol.keyFor(value) ?? null };
    }
    if (typeof value === "function") {
        return { value_type: "function", source: functionSource(value) };
    }
    const object = value;
    const reference = references.get(object);
    if (reference !== undefined) return { $ref: reference };
    references.set(object, location);
    if (Array.isArray(value)) {
        return Array.from(value, (item, index) => encodeValue(item, references, `${location}/${index}`));
    }
    if (value instanceof Date) {
        const time = Date.prototype.getTime.call(value);
        return { value_type: "Date", value: Number.isFinite(time)
            ? Date.prototype.toISOString.call(value) : null };
    }
    if (value instanceof Map) {
        return { value_type: "Map", entries: Array.from(value.entries(), ([key, item], index) => [
            encodeValue(key, references, `${location}/entries/${index}/0`),
            encodeValue(item, references, `${location}/entries/${index}/1`),
        ]) };
    }
    if (value instanceof Set) {
        return { value_type: "Set", values: Array.from(value.values(), (item, index) =>
            encodeValue(item, references, `${location}/values/${index}`)) };
    }
    const output = {};
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
        Object.defineProperty(output, key, {
            value: "value" in descriptor
                ? encodeValue(descriptor.value, references, `${location}/${key}`)
                : { value_type: "accessor",
                    get: descriptor.get === undefined ? null : functionSource(descriptor.get),
                    set: descriptor.set === undefined ? null : functionSource(descriptor.set) },
            enumerable: true, configurable: true, writable: true,
        });
    }
    return output;
}

/** Only the fixed six-field envelope is HHError; arbitrary data remains open. */
export function is_hh_error(value: unknown): value is HHError {
    const ancestors = new Set<object>();
    function check(candidate: unknown): boolean {
        if (typeof candidate !== "object" || candidate === null || ancestors.has(candidate)) return false;
        const descriptors = Object.getOwnPropertyDescriptors(candidate);
        if (Reflect.ownKeys(descriptors).length !== fields.length
            || !fields.every((field) => descriptors[field] !== undefined && "value" in descriptors[field])) {
            return false;
        }
        if (!fields.slice(0, 4).every((field) => typeof descriptors[field].value === "string")
            || !Array.isArray(descriptors.data.value) || !Array.isArray(descriptors.causes.value)) {
            return false;
        }
        ancestors.add(candidate);
        const causes = descriptors.causes.value;
        let valid = true;
        for (let i = 0; i < causes.length; ++i) {
            if (!check(causes[i])) { valid = false; break; }
        }
        ancestors.delete(candidate);
        return valid;
    }
    try { return check(value); }
    catch { return false; }
}

/** Normalize at the boundary. Existing HHError is forwarded by reference. */
export function normalize_error(value: unknown, context: ErrorContext): HHError {
    const ancestors = new WeakMap<object, string>();
    function normalize(thrown: unknown, location: string): HHError {
        if (is_hh_error(thrown)) return thrown;
        const error: HHError = {
            source: context.source, operation: context.operation, type: "exception",
            message: typeof thrown === "string" ? thrown : "Thrown value",
            data: [], causes: [],
        };
        if (context.data !== undefined) error.data.push(...context.data);
        function addCause(cause: unknown, field: string): void {
            const reference = typeof cause === "object" && cause !== null
                ? ancestors.get(cause) : undefined;
            if (reference !== undefined) error.data.push({ field, $ref: reference });
            else error.causes.push(normalize(cause, `${location}/${field}`));
        }
        try {
            if (typeof thrown === "object" && thrown !== null) ancestors.set(thrown, location);
            if (typeof thrown !== "object" || thrown === null || Array.isArray(thrown)
                || thrown instanceof Date || thrown instanceof Map || thrown instanceof Set) {
                error.data.unshift(encodeValue(thrown));
                return error;
            }
            const descriptors = Object.getOwnPropertyDescriptors(thrown);
            const details: Record<string, unknown> = {};
            error.data.unshift(details);
            let prototype: object | null = thrown;
            const prototypes = new Set<object>();
            while (prototype !== null && !prototypes.has(prototype)) {
                prototypes.add(prototype);
                const name = Object.getOwnPropertyDescriptor(prototype, "name");
                if (name !== undefined) {
                    if ("value" in name) details.name = encodeValue(name.value);
                    break;
                }
                prototype = Object.getPrototypeOf(prototype);
            }
            const message = descriptors.message;
            if (message !== undefined && "value" in message && typeof message.value === "string") {
                error.message = message.value;
            }
            if (thrown instanceof SyntaxError) error.type = "protocol_error";
            else if (typeof descriptors.errno?.value === "number"
                && typeof descriptors.syscall?.value === "string") error.type = "system_error";
            else if (thrown instanceof AggregateError) error.type = "aggregate_error";
            for (const [key, descriptor] of Object.entries(descriptors)) {
                if (key === "cause" && "value" in descriptor) {
                    addCause(descriptor.value, "cause");
                } else if (key === "errors" && thrown instanceof AggregateError && "value" in descriptor
                    && Array.isArray(descriptor.value)) {
                    Array.prototype.forEach.call(descriptor.value,
                        (cause: unknown, index: number) => addCause(cause, `errors/${index}`));
                } else {
                    let encoded = "value" in descriptor ? encodeValue(descriptor.value)
                        : { value_type: "accessor",
                            get: descriptor.get === undefined ? null : functionSource(descriptor.get),
                            set: descriptor.set === undefined ? null : functionSource(descriptor.set) };
                    if (key === "stack" && thrown instanceof Error && descriptor.get !== undefined
                        && functionSource(descriptor.get).includes("[native code]")) {
                        try { encoded = encodeValue(Reflect.apply(descriptor.get, thrown, [])); }
                        catch (stackError) { addCause(stackError, "stack"); }
                    }
                    Object.defineProperty(details, key, {
                        value: encoded, enumerable: true, configurable: true, writable: true,
                    });
                }
            }
        } catch (inspectionError) {
            error.data.unshift({ value_type: typeof thrown, api: "capture_error_metadata" });
            addCause(inspectionError, "metadata");
        } finally {
            if (typeof thrown === "object" && thrown !== null) ancestors.delete(thrown);
        }
        return error;
    }
    return normalize(value, "$");
}
