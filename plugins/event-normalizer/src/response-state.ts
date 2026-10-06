import type { Result } from "./tool-state.js";
import { extractProviderFields } from "./provider-fields.js";

export const ResponseState = {
    dang_suy_nghi: "dang_suy_nghi",
    dang_tra_loi: "dang_tra_loi",
    da_xay_ra_loi: "da_xay_ra_loi",
} as const;

export type ResponseState = typeof ResponseState[keyof typeof ResponseState];

export type SessionEvent = {
    source: string;
    type: string;
    data?: unknown;
    [key: string]: unknown;
};

export function createResponseState() {
let checkpoint: ResponseState | null = null;

function success<T>(value: T): Result<T> { return { value, error: null }; }
function failure(message: string, data: unknown[] = []): Result<never> {
    return { value: null, error: { source: "event-normalizer", operation: "update_response_state",
        type: "schema_error", message, data, causes: [] } };
}

function updateResponseState(event: SessionEvent): Result<ResponseState | null> {
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
        return failure("Event must be an object", [{ event }]);
    }
    if (event.type === "request_failed") {
        checkpoint = ResponseState.da_xay_ra_loi;
        return success(checkpoint);
    }
    if (event.type === "request_start") {
        checkpoint = null;
        return success(checkpoint);
    }
    if (event.type === "request_finished") return success(checkpoint);
    if (event.source !== "provider" || event.type !== "data") return success(checkpoint);

    const parsed = extractProviderFields(event);
    if (parsed.error) return parsed;
    const hasContent = parsed.value.some(delta => delta.content !== null);
    const hasReasoning = parsed.value.some(delta => delta.reasoning !== null);
    const next = hasContent ? ResponseState.dang_tra_loi : hasReasoning ? ResponseState.dang_suy_nghi : null;
    if (next !== null) checkpoint = next;
    return success(checkpoint);
}

function responseStateCheckpoint(): ResponseState | null { return checkpoint; }
return { updateResponseState, responseStateCheckpoint };
}

export const { updateResponseState, responseStateCheckpoint } = createResponseState();
