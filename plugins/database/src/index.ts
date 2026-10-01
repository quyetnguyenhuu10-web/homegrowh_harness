import {
    normalize_error,
    type HHError,
    type Plugin,
    type PluginRequest,
    type Result,
} from "@hh/plugin-loader";
import { appendEvent, deleteEvent, insertEventAfter } from "./store.js";
import type { AppendInput, DeleteInput, InsertAfterInput } from "./types.js";

const Api = {
    append: 1,
    delete: 2,
    insertAfter: 3,
    getError: 4,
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

function invokeApi(request: PluginRequest): Result<unknown> {
    const parsed = inputObject(request);
    if (parsed.error !== null) return failure(parsed.error);

    switch (request.api) {
        case Api.append: {
            const input = parsed.value as AppendInput;
            return success({
                row_position: appendEvent(input.directory, input.file, input.event),
            });
        }
        case Api.delete: {
            const input = parsed.value as DeleteInput;
            return success({
                row_position: deleteEvent(input.directory, input.file, input.row_position),
            });
        }
        case Api.insertAfter: {
            const input = parsed.value as InsertAfterInput;
            return success({
                row_position: insertEventAfter(
                    input.directory,
                    input.file,
                    input.row_position,
                    input.event,
                ),
            });
        }
        default:
            return failure(makeError("invoke", "validation_error", "Database API is unsupported",
                [{ api_id: request.api }]));
    }
}

function invoke(request: PluginRequest): Result<unknown> | HHError[] {
    if (request.api === Api.getError) return errors.splice(0);

    let result: Result<unknown>;
    try {
        result = invokeApi(request);
    } catch (error) {
        result = failure(normalize_error(error, {
            source: "database",
            operation: request.api === Api.append ? "append"
                : request.api === Api.delete ? "delete"
                    : request.api === Api.insertAfter ? "insert_after"
                        : "invoke",
        }));
    }
    if (result.error !== null) errors.push(result.error);
    return result;
}

export const plugin = { invoke } satisfies Plugin;
