import {
    normalize_error,
    type HHError,
    type Plugin,
    type PluginRequest,
    type Result,
} from "@hh/plugin";
import { appendEvent, appendEventsBatch, saveTerminalResult, deleteEvent, getSessionCurrent, insertEventAfter, materializeNormalizedHistory, readAllEvents, readEventPage, readMessageBody, readNormalizedHistory, readProtocolHistory, readTerminalStream } from "./store.js";
import type { AppendBatchInput, AppendInput, DeleteInput, InsertAfterInput, ReadAllInput, ReadEventPageInput } from "./types.js";
import { appendDelivery, appendTerminalDelta } from "./store.js";
import type { RuntimeEvent } from "./types.js";

const Api = {
    append: 1,
    delete: 2,
    insertAfter: 3,
    getError: 4,
    readAll: 5,
    readMessageBody: 6,
    readEventPage: 7,
    appendBatch: 8,
    getSessionCurrent: 9,
    materializeNormalized: 10,
    readNormalized: 11,
    readProtocolHistory: 12,
    saveTerminalResult: 13,
    readTerminalStream: 14,
    appendDelivery: 15,
    appendTerminalDelta: 16,
} as const;

const errors: HHError[] = [];

function success<T>(value: T): Result<T> {
    return { value, error: null };
}

function failure(error: HHError): Result<never> {
    return { value: null, error };
}

function makeError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
    return { source: "database", operation, type, message, data, causes: [] };
}

function inputObject(request: PluginRequest): Result<Record<string, unknown>> {
    if (typeof request.input !== "object" || request.input === null || Array.isArray(request.input)) {
        return failure(makeError("invoke", "validation_error", "API input must be an object",
            [{ api_id: request.api, input: request.input }]));
    }
    return success(request.input as Record<string, unknown>);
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
function numberField(input: Record<string, unknown>, name: string): number {
    const value = input[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
        throw makeError("invoke", "validation_error", `${name} must be a positive integer`);
    return value;
}

async function invokeApi(request: PluginRequest): Promise<Result<unknown>> {
    const parsed = inputObject(request);
    if (parsed.error !== null) return failure(parsed.error);

    switch (request.api) {
        case Api.append: {
            const input = parsed.value as AppendInput;
            return success({
                row_position: await appendEvent(input.directory, input.file, input.event, input.protocol_registry_path),
            });
        }
        case Api.delete: {
            const input = parsed.value as DeleteInput;
            return success({
                row_position: await deleteEvent(input.directory, input.file, input.row_position),
            });
        }
        case Api.insertAfter: {
            const input = parsed.value as InsertAfterInput;
            return success({
                row_position: await insertEventAfter(
                    input.directory,
                    input.file,
                    input.row_position,
                    input.event,
                    input.protocol_registry_path,
                ),
            });
        }
        case Api.readAll: {
            const input = parsed.value as ReadAllInput;
            return success(await readAllEvents(input.directory, input.file));
        }
        case Api.readMessageBody: {
            const input = parsed.value;
            return success(await readMessageBody(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readEventPage: {
            const input = parsed.value as ReadEventPageInput;
            return success(await readEventPage(input.directory, input.file, input.before_row_position, input.limit, input.after_row_position));
        }
        case Api.appendBatch: {
            const input = parsed.value as AppendBatchInput;
            return success({
                row_positions: await appendEventsBatch(input.directory, input.file, input.events, input.protocol_registry_path),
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
                requiredPath(input, "terminal_id"), Number(input.command_id),
                String(input.bytes_base64));
            return success({ stored: true });
        }
        case Api.readTerminalStream: {
            const input = parsed.value;
            return success(await readTerminalStream(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "terminal_id"), Number(input.command_id)));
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
        default:
            return failure(makeError("invoke", "validation_error", "Database API is unsupported",
                [{ api_id: request.api }]));
    }
}

async function invoke(request: PluginRequest): Promise<Result<unknown> | HHError[]> {
    if (request.api === Api.getError) return errors.splice(0);

    let result: Result<unknown>;
    try {
        result = await invokeApi(request);
    } catch (error) {
        result = failure(normalize_error(error, {
            source: "database",
            operation: request.api === Api.append ? "append"
                : request.api === Api.delete ? "delete"
                    : request.api === Api.insertAfter ? "insert_after"
                        : request.api === Api.readAll ? "read_all"
                            : request.api === Api.readMessageBody ? "read_message_body"
                                : request.api === Api.readEventPage ? "read_event_page"
                                : request.api === Api.appendBatch ? "append_batch"
                                    : request.api === Api.getSessionCurrent ? "get_session_current"
                                        : request.api === Api.materializeNormalized ? "materialize_normalized_history"
                                            : request.api === Api.readNormalized ? "read_normalized_history"
                                                : request.api === Api.readProtocolHistory ? "read_protocol_history"
                        : "invoke",
        }));
    }
    if (result.error !== null) errors.push(result.error);
    return result;
}

export const plugin = { invoke } satisfies Plugin;
