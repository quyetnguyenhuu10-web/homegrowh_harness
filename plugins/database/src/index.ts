import {
    normalize_error,
    type HHError,
    type Plugin,
    type PluginRequest,
    type Result,
} from "@hh/plugin-loader";
import { appendEvent, appendEventsBatch, deleteEvent, getSessionCurrent, insertEventAfter, materializeNormalizedHistory, readAllEvents, readEventPage, readMessageBody, readNormalizedHistory, readProtocolHistory } from "./store.js";
import type { AppendBatchInput, AppendInput, DeleteInput, InsertAfterInput, ReadAllInput, ReadEventPageInput } from "./types.js";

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
