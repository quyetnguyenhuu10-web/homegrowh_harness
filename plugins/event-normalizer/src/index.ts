import { updateToolState, type HHError, type Result, type SessionToolEvent } from "./tool-state.js";
import { updateResponseState, type SessionEvent } from "./response-state.js";
import { extractResponseText } from "./response-text.js";
import { extractProviderFields } from "./provider-fields.js";

export { createToolState, ToolState, toolStateCheckpoint, updateToolState } from "./tool-state.js";
export type { HHError, Result, SessionToolEvent } from "./tool-state.js";
export { createResponseState, ResponseState, responseStateCheckpoint, updateResponseState } from "./response-state.js";
export type { SessionEvent } from "./response-state.js";
export { extractResponseText } from "./response-text.js";
export { extractProviderFields } from "./provider-fields.js";
export type { NormalizedProviderDelta, NormalizedToolFragment } from "./provider-fields.js";

type PluginRequest = {
    api: number;
    input?: unknown;
};

type UpdateToolStateInput = {
    event: SessionToolEvent;
};

const Api = {
    updateToolState: 1,
    getError: 2,
    updateResponseState: 3,
    extractResponseText: 4,
    extractProviderFields: 5,
} as const;

const errors: HHError[] = [];

function failure(message: string, data: unknown[] = []): Result<never> {
    return {
        value: null,
        error: {
            source: "event-normalizer",
            operation: "invoke",
            type: "validation_error",
            message,
            data,
            causes: [],
        },
    };
}

function invoke(request: PluginRequest): Result<unknown> | HHError[] {
    if (request.api === Api.getError) return errors.splice(0);

    let result: Result<unknown>;
    if (request.api === Api.updateToolState) {
        const input = request.input as UpdateToolStateInput;
        result = updateToolState(input?.event);
    } else if (request.api === Api.updateResponseState) {
        result = updateResponseState(request.input as SessionEvent);
    } else if (request.api === Api.extractResponseText) {
        result = extractResponseText(request.input as SessionEvent);
    } else if (request.api === Api.extractProviderFields) {
        result = extractProviderFields(request.input as SessionEvent);
    } else {
        result = failure("Event normalizer API is unsupported", [{ api_id: request.api }]);
    }

    if (result.error !== null) errors.push(result.error);
    return result;
}

export const plugin = { invoke };
