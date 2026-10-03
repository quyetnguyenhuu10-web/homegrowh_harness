import {
    normalize_error,
    type HHError,
    type Plugin,
    type PluginRequest,
    type Result,
} from "@hh/plugin-loader";
import {
    appendConversation,
    appendConversationArray,
    deleteConversation,
    deleteConversationArray,
    insertConversationArray,
} from "./store.js";
import type {
    AppendConversationArrayInput,
    AppendConversationInput,
    DeleteConversationArrayInput,
    DeleteConversationInput,
    InsertConversationArrayInput,
} from "./types.js";

const Api = {
    appendConversation: 6,
    appendConversationArray: 7,
    insertConversationArray: 8,
    deleteConversationArray: 9,
    deleteConversation: 10,
    getError: 11,
} as const;

const errors: HHError[] = [];

function success<T>(value: T): Result<T> { return { value, error: null }; }
function failure(error: HHError): Result<never> { return { value: null, error }; }

function makeError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
    return { source: "state_conversations", operation, type, message, data, causes: [] };
}

function inputObject(request: PluginRequest): Result<Record<string, unknown>> {
    if (typeof request.input !== "object" || request.input === null || Array.isArray(request.input)) {
        return failure(makeError("invoke", "validation_error", "API input must be an object",
            [{ api_id: request.api, input: request.input }]));
    }
    return success(request.input as Record<string, unknown>);
}

function operationName(api: number): string {
    switch (api) {
        case Api.appendConversation: return "append_conversation";
        case Api.appendConversationArray: return "append_conversation_array";
        case Api.insertConversationArray: return "insert_conversation_array";
        case Api.deleteConversationArray: return "delete_conversation_array";
        case Api.deleteConversation: return "delete_conversation";
        default: return "invoke";
    }
}

async function invokeApi(request: PluginRequest): Promise<Result<unknown>> {
    const parsed = inputObject(request);
    if (parsed.error !== null) return failure(parsed.error);
    switch (request.api) {
        case Api.appendConversation: return success(await appendConversation(parsed.value as AppendConversationInput));
        case Api.appendConversationArray: return success(await appendConversationArray(parsed.value as AppendConversationArrayInput));
        case Api.insertConversationArray: return success(await insertConversationArray(parsed.value as InsertConversationArrayInput));
        case Api.deleteConversationArray: return success(await deleteConversationArray(parsed.value as DeleteConversationArrayInput));
        case Api.deleteConversation: return success(await deleteConversation(parsed.value as DeleteConversationInput));
        default:
            return failure(makeError("invoke", "validation_error", "State conversations API is unsupported",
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
            source: "state_conversations",
            operation: operationName(request.api),
        }));
    }
    if (result.error !== null) errors.push(result.error);
    return result;
}

export const plugin = { invoke } satisfies Plugin;
