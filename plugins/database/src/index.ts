import {
    normalize_error,
    type HHError,
    type Plugin,
    type PluginRequest,
    type Result,
} from "@hh/plugin-loader";
import { appendEvent, appendEventsBatch, deleteEvent, getSessionCurrent, insertEventAfter, readAllEvents, readEventPage, readMessageBody } from "./store.js";
import type { AppendBatchInput, AppendInput, DeleteInput, GetSessionCurrentInput, InsertAfterInput, ReadAllInput, ReadEventPageInput, ReadMessageBodyInput } from "./types.js";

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

async function invokeApi(request: PluginRequest): Promise<Result<unknown>> {
    const parsed = inputObject(request);
    if (parsed.error !== null) return failure(parsed.error);

    switch (request.api) {
        case Api.append: {
            const input = parsed.value as AppendInput;
            return success({
                row_position: await appendEvent(input.directory, input.file, input.event),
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
                ),
            });
        }
        case Api.readAll: {
            const input = parsed.value as ReadAllInput;
            return success(await readAllEvents(input.directory, input.file));
        }
        case Api.readMessageBody: {
            const input = parsed.value as ReadMessageBodyInput;
            return success(await readMessageBody(input.directory, input.file));
        }
        case Api.readEventPage: {
            const input = parsed.value as ReadEventPageInput;
            return success(await readEventPage(input.directory, input.file, input.before_row_position, input.limit, input.after_row_position));
        }
        case Api.appendBatch: {
            const input = parsed.value as AppendBatchInput;
            return success({
                row_positions: await appendEventsBatch(input.directory, input.file, input.events),
            });
        }
        case Api.getSessionCurrent: {
            const input = parsed.value as GetSessionCurrentInput;
            return success(await getSessionCurrent(input.directory, input.file));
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
                        : "invoke",
        }));
    }
    if (result.error !== null) errors.push(result.error);
    return result;
}

export const plugin = { invoke } satisfies Plugin;
