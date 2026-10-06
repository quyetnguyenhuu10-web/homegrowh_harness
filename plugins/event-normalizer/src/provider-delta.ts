import type { Result } from "./tool-state.js";
import type { SessionEvent } from "./response-state.js";
import { objectValue, providerDeltaPaths } from "./aliases.js";

function valuesAtPath(value: unknown, path: readonly string[], index = 0): Record<string, unknown>[] {
    if (index === path.length) {
        const object = objectValue(value);
        return object === null ? [] : [object];
    }
    const part = path[index]!;
    if (part === "*") {
        return Array.isArray(value) ? value.flatMap(item => valuesAtPath(item, path, index + 1)) : [];
    }
    const object = objectValue(value);
    return object === null ? [] : valuesAtPath(object[part], path, index + 1);
}

export function providerDeltas(event: SessionEvent): Result<Record<string, any>[]> {
    if (event.source !== "provider" || event.type !== "data") return { value: [], error: null };
    const data = event.data as { raw?: unknown } | undefined;
    if (data?.raw === "[DONE]" || data?.raw === undefined) return { value: [], error: null };
    try {
        const payload = typeof data.raw === "string" ? JSON.parse(data.raw) : data.raw;
        const paths = providerDeltaPaths();
        if (paths.error) return paths;
        return { value: paths.value.flatMap(path => valuesAtPath(payload, path)), error: null };
    } catch (cause) {
        return { value: null, error: { source: "event-normalizer", operation: "parse_provider_delta",
            type: "schema_error", message: cause instanceof Error ? cause.message : String(cause),
            data: [{ raw: data.raw, name: cause instanceof Error ? cause.name : null,
                stack: cause instanceof Error ? cause.stack : null }], causes: [] } };
    }
}
