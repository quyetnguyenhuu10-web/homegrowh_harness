import aliases from "./event_alias.json" with { type: "json" };
import type { Result } from "./tool-state.js";

export type AliasField = Exclude<keyof typeof aliases, "provider_delta_paths">;
export type JsonObject = Record<string, unknown>;

function failure(message: string, data: unknown[] = []): Result<never> {
    return { value: null, error: { source: "event-normalizer", operation: "resolve_alias",
        type: "schema_error", message, data, causes: [] } };
}

export function objectValue(value: unknown): JsonObject | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : null;
}

export function aliasesFor(field: AliasField): Result<string[]> {
    const value = (aliases as Record<string, unknown>)[field];
    if (!Array.isArray(value) || value.length === 0 || value.some(name => typeof name !== "string" || name.length === 0)) {
        return failure("Invalid event alias configuration", [{ field, value }]);
    }
    return { value: value as string[], error: null };
}

export function aliasedValue(object: JsonObject, field: AliasField): Result<unknown | null> {
    const names = aliasesFor(field);
    if (names.error) return names;
    for (const name of names.value) if (Object.hasOwn(object, name)) return { value: object[name], error: null };
    return { value: null, error: null };
}

export function aliasedString(object: JsonObject, field: AliasField): Result<string | null> {
    const value = aliasedValue(object, field);
    if (value.error) return value;
    return { value: typeof value.value === "string" && value.value.length > 0 ? value.value : null, error: null };
}

export function providerDeltaPaths(): Result<string[][]> {
    const value = (aliases as Record<string, unknown>).provider_delta_paths;
    if (!Array.isArray(value) || value.length === 0 || value.some(path => !Array.isArray(path)
        || path.length === 0 || path.some(part => typeof part !== "string" || part.length === 0))) {
        return failure("Invalid provider delta path configuration", [{ value }]);
    }
    return { value: value as string[][], error: null };
}
