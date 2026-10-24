import { normalize_error, type HHError } from "./error.js";
import { appendEvent, appendEventsBatch, saveTerminalResult, deleteEvent, getSessionCurrent, insertEventAfter, materializeNormalizedHistory, readAllEvents, readEventPage, readMessageBody, readNormalizedHistory, readProtocolHistory, readTerminalStream, readDisplayCacheVersion, replaceDisplayCache, readDisplayCachePage, readDisplayCacheDelta, readDisplayCacheTool, readDisplayCacheRow, applyDisplayCacheDelta } from "./store.js";
import type { DisplayToolCacheEntry } from "./store.js";
import { appendDelivery, appendTerminalDelta } from "./store.js";
import { runStoreOperation } from "./failover.js";
import type { RuntimeEvent } from "./types.js";

export const STORE_OPERATIONS = {
    append: "append",
    delete: "delete",
    insertAfter: "insert_after",
    getError: "get_error",
    readAll: "read_all",
    readMessageBody: "read_message_body",
    readEventPage: "read_event_page",
    appendBatch: "append_batch",
    getSessionCurrent: "get_session_current",
    materializeNormalized: "materialize_normalized_history",
    readNormalized: "read_normalized_history",
    readProtocolHistory: "read_protocol_history",
    saveTerminalResult: "save_terminal_result",
    readTerminalStream: "read_terminal_stream",
    appendDelivery: "append_delivery",
    appendTerminalDelta: "append_terminal_delta",
    readDisplayCacheVersion: "read_display_cache_version",
    replaceDisplayCache: "replace_display_cache",
    readDisplayCachePage: "read_display_cache_page",
    readDisplayCacheDelta: "read_display_cache_delta",
    readDisplayCacheTool: "read_display_cache_tool",
    applyDisplayCacheDelta: "apply_display_cache_delta",
    readDisplayCacheRow: "read_display_cache_row",
} as const;

type Result<T> = { value: T; error: null } | { value: null; error: HHError };
export type StoreOperation = typeof STORE_OPERATIONS[keyof typeof STORE_OPERATIONS];
export type ConversationStore = {
    invoke(name: string, input?: Record<string, unknown>): Promise<Result<unknown>>;
};

const Api = STORE_OPERATIONS;

function success<T>(value: T): Result<T> {
    return { value, error: null };
}

function failure(error: HHError): Result<never> {
    return { value: null, error };
}

function makeError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
    return { source: "database", operation, type, message, data, causes: [] };
}

function inputObject(request: { api: string; input: unknown }): Result<Record<string, unknown>> {
    if (!record(request.input)) {
        return failure(makeError("invoke", "validation_error", "API input must be an object",
                [{ operation: request.api, input: request.input }]));
    }
    return success(request.input);
}

function requiredPath(input: Record<string, unknown>, name: string): string {
    const value = input[name];
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`${name} must be a nonempty string`);
    }
    return value;
}

function optionalRegistry(input: Record<string, unknown>): string | undefined {
    const value = input.protocol_registry_path;
    return value === undefined ? undefined : requiredPath(input, "protocol_registry_path");
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function uint64(value: unknown): value is number | bigint {
    return typeof value === "bigint" ? value >= 0n && value <= 18446744073709551615n
        : typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function runtimeEvent(value: unknown): value is RuntimeEvent {
    return record(value) && typeof value.kind === "string" && uint64(value.sequence)
        && uint64(value.timestamp_ms) && typeof value.source === "string"
        && typeof value.type === "string" && Number.isInteger(value.level)
        && Array.isArray(value.references) && value.references.every((r: unknown) =>
            record(r) && typeof r.type === "string" && typeof r.value === "string")
        && (value.command_id === undefined || uint64(value.command_id))
        && (value.state === undefined || typeof value.state === "string");
}
function optionalPayloadTypes(input: Record<string, unknown>): string[] | undefined {
    const value = input.payload_types;
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === "string"))
        throw makeError("read_display_cache_delta", "validation_error", "payload_types must be an array of strings");
    return value;
}
function numberField(input: Record<string, unknown>, name: string): number {
    const value = input[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
        throw makeError("invoke", "validation_error", `${name} must be a positive integer`);
    return value;
}
function countField(input: Record<string, unknown>, name: string): number {
    const value = input[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw makeError("invoke", "validation_error", `${name} must be a nonnegative integer`);
    return value;
}
function displayRows(value: unknown): value is { id: string; row: unknown }[] {
    if (!Array.isArray(value)) return false;
    const entries: unknown[] = value;
    return entries.every(entry => record(entry) && typeof entry.id === "string" && entry.id.length > 0
        && record(entry.row));
}
function displayTools(value: unknown): value is DisplayToolCacheEntry[] {
    if (!Array.isArray(value)) return false;
    const entries: unknown[] = value;
    return entries.every(entry => record(entry) && typeof entry.id === "string" && entry.id.length > 0
        && typeof entry.run_id === "string" && entry.run_id.length > 0
        && typeof entry.turn_id === "string" && entry.turn_id.length > 0
        && typeof entry.call_id === "string" && entry.call_id.length > 0
        && typeof entry.snapshot_position === "string" && /^\d+$/.test(entry.snapshot_position)
        && typeof entry.name === "string" && entry.name.length > 0
        && record(entry.arguments)
        && (entry.terminal_id === undefined || typeof entry.terminal_id === "string")
        && (entry.command_id === undefined || typeof entry.command_id === "number"
            && Number.isSafeInteger(entry.command_id) && entry.command_id > 0));
}
function eventField(input: Record<string, unknown>, name: string): RuntimeEvent {
    const value = input[name];
    if (!runtimeEvent(value)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    return value;
}
function eventArrayField(input: Record<string, unknown>, name: string): RuntimeEvent[] {
    const value = input[name];
    if (!Array.isArray(value)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    const events: unknown[] = value;
    if (!events.every(runtimeEvent)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    return events;
}
function uintField(input: Record<string, unknown>, name: string): number | bigint {
    const value = input[name];
    if (!uint64(value)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    return value;
}
function optionalUintField(input: Record<string, unknown>, name: string): number | bigint | undefined {
    return input[name] === undefined ? undefined : uintField(input, name);
}
function decimalField(input: Record<string, unknown>, key: string): string {
    const value = input[key];
    if (typeof value !== "string" || !/^\d+$/.test(value))
        throw makeError("invoke", "validation_error", `Invalid ${key}`);
    return value;
}

async function invokeApi(request: { api: string; input: unknown }): Promise<Result<unknown>> {
    const parsed = inputObject(request);
    if (parsed.error !== null) return failure(parsed.error);

    switch (request.api) {
        case Api.append: {
            const input = parsed.value;
            return success({
                row_position: await appendEvent(requiredPath(input, "directory"), requiredPath(input, "file"),
                    eventField(input, "event"), optionalRegistry(input)),
            });
        }
        case Api.delete: {
            const input = parsed.value;
            return success({
                row_position: await deleteEvent(requiredPath(input, "directory"), requiredPath(input, "file"),
                    uintField(input, "row_position")),
            });
        }
        case Api.insertAfter: {
            const input = parsed.value;
            return success({
                row_position: await insertEventAfter(
                    requiredPath(input, "directory"), requiredPath(input, "file"),
                    uintField(input, "row_position"), eventField(input, "event"), optionalRegistry(input),
                ),
            });
        }
        case Api.readAll: {
            const input = parsed.value;
            return success(await readAllEvents(requiredPath(input, "directory"), requiredPath(input, "file")));
        }
        case Api.readMessageBody: {
            const input = parsed.value;
            return success(await readMessageBody(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readEventPage: {
            const input = parsed.value;
            return success(await readEventPage(requiredPath(input, "directory"), requiredPath(input, "file"),
                optionalUintField(input, "before_row_position"), numberField(input, "limit"),
                optionalUintField(input, "after_row_position")));
        }
        case Api.appendBatch: {
            const input = parsed.value;
            return success({
                row_positions: await appendEventsBatch(requiredPath(input, "directory"), requiredPath(input, "file"),
                    eventArrayField(input, "events"), optionalRegistry(input)),
            });
        }
        case Api.getSessionCurrent: {
            const input = parsed.value;
            return success(await getSessionCurrent(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.materializeNormalized: {
            const input = parsed.value;
            return success(await materializeNormalizedHistory(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readNormalized: {
            const input = parsed.value;
            return success(await readNormalizedHistory(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readProtocolHistory: {
            const input = parsed.value;
            const flag = input.include_thinking_in_history;
            if (flag !== undefined && typeof flag !== "boolean") {
                throw new TypeError("include_thinking_in_history must be boolean");
            }
            return success(await readProtocolHistory(
                requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "endpoint_url"), optionalRegistry(input), flag,
            ));
        }
        case Api.saveTerminalResult: {
            const input = parsed.value;
            await saveTerminalResult(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "terminal_id"), numberField(input, "command_id"),
                requiredPath(input, "bytes_base64"));
            return success({ stored: true });
        }
        case Api.readTerminalStream: {
            const input = parsed.value;
            return success(await readTerminalStream(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "terminal_id"), numberField(input, "command_id")));
        }
        case Api.appendDelivery: {
            const input = parsed.value;
            if (!runtimeEvent(input.event)) return failure(makeError("append_delivery", "validation_error", "Invalid runtime event"));
            return success(await appendDelivery(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "delivery_id"), input.event, optionalRegistry(input)));
        }
        case Api.appendTerminalDelta: {
            const input = parsed.value;
            if (typeof input.bytes_base64 !== "string" || typeof input.completed !== "boolean")
                return failure(makeError("append_terminal_delta", "validation_error", "Invalid terminal bytes or completion flag"));
            return success(await appendTerminalDelta(requiredPath(input, "directory"), requiredPath(input, "file"), {
                stream_id: requiredPath(input, "stream_id"), cursor: numberField(input, "cursor"),
                terminal_id: requiredPath(input, "terminal_id"), command_id: numberField(input, "command_id"),
                bytes_base64: input.bytes_base64, completed: input.completed,
            }));
        }
        case Api.readDisplayCacheVersion: {
            const input = parsed.value;
            return success(await readDisplayCacheVersion(requiredPath(input, "directory"), requiredPath(input, "file")));
        }
        case Api.replaceDisplayCache: {
            const input = parsed.value;
            if (typeof input.revision !== "string" || !displayRows(input.rows)
                || input.tools !== undefined && !displayTools(input.tools))
                return failure(makeError("replace_display_cache", "validation_error", "Invalid revision or rows"));
            return success(await replaceDisplayCache(requiredPath(input, "directory"), requiredPath(input, "file"),
                input.revision, input.rows, displayTools(input.tools) ? input.tools : [],
                typeof input.through_position === "string" && typeof input.mutation_epoch === "string"
                  && typeof input.terminal_revision === "string" ? {
                    through_position: input.through_position, mutation_epoch: input.mutation_epoch,
                    terminal_revision: input.terminal_revision,
                  } : undefined));
        }
        case Api.readDisplayCachePage: {
            const input = parsed.value;
            if (input.direction !== "latest" && input.direction !== "older" && input.direction !== "newer")
                return failure(makeError("read_display_cache_page", "validation_error", "Invalid page direction"));
            return success(await readDisplayCachePage(requiredPath(input, "directory"), requiredPath(input, "file"),
                numberField(input, "limit"), input.direction,
                typeof input.anchor_id === "string" ? input.anchor_id : undefined));
        }
        case Api.readDisplayCacheDelta: {
            const input = parsed.value;
            return success(await readDisplayCacheDelta(requiredPath(input, "directory"), requiredPath(input, "file"), numberField(input, "limit"), optionalPayloadTypes(input)));
        }
        case Api.readDisplayCacheTool: {
            const input = parsed.value;
            return success(await readDisplayCacheTool(requiredPath(input, "directory"), requiredPath(input, "file"), {
                ...(typeof input.run_id === "string" ? { run_id: input.run_id } : {}),
                ...(typeof input.turn_id === "string" ? { turn_id: input.turn_id } : {}),
                ...(typeof input.call_id === "string" ? { call_id: input.call_id } : {}),
                ...(typeof input.terminal_id === "string" ? { terminal_id: input.terminal_id } : {}),
                ...(typeof input.command_id === "number" ? { command_id: input.command_id } : {}),
            }));
        }
        case Api.applyDisplayCacheDelta: {
            const input = parsed.value;
            for (const field of ["expected_position", "through_position", "mutation_epoch",
                "expected_terminal_revision", "through_terminal_revision"])
                if (typeof input[field] !== "string" || !/^\d+$/.test(input[field]))
                    return failure(makeError("apply_display_cache_delta", "validation_error", `Invalid ${field}`));
            if (!displayRows(input.rows) || !displayTools(input.tools))
                return failure(makeError("apply_display_cache_delta", "validation_error", "Invalid cache updates"));
            return success(await applyDisplayCacheDelta(requiredPath(input, "directory"), requiredPath(input, "file"), {
                expected_position: decimalField(input, "expected_position"),
                through_position: decimalField(input, "through_position"),
                mutation_epoch: decimalField(input, "mutation_epoch"),
                expected_terminal_revision: decimalField(input, "expected_terminal_revision"),
                through_terminal_revision: decimalField(input, "through_terminal_revision"),
                event_count: countField(input, "event_count"),
                terminal_count: countField(input, "terminal_count"),
                rows: input.rows, tools: input.tools,
            }));
        }
        case Api.readDisplayCacheRow: {
            const input = parsed.value;
            return success(await readDisplayCacheRow(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "row_id")));
        }
        default:
            return failure(makeError("invoke", "validation_error", "Database API is unsupported",
                [{ operation: request.api }]));
    }
}

/** Direct, in-process Store facade. Each caller owns its diagnostic queue;
 * the SQLite connection/transaction lifetime stays inside each operation.
 */
export function createConversationStore(): ConversationStore {
    const errors: HHError[] = [];
    return {
        async invoke(name, input = {}) {
            if (name === Api.getError) return success(errors.splice(0));

            let result: Result<unknown>;
            try {
                if (typeof input.directory === "string" && input.directory.length > 0
                    && typeof input.file === "string" && input.file.length > 0) {
                    result = await runStoreOperation(input.directory, input.file, name, actualFile =>
                        invokeApi({ api: name, input: { ...input, file: actualFile } }));
                } else {
                    result = await invokeApi({ api: name, input });
                }
            } catch (error) {
                result = failure(normalize_error(error, { source: "database", operation: name }));
            }
            if (result.error !== null) errors.push(result.error);
            return result;
        },
    };
}
