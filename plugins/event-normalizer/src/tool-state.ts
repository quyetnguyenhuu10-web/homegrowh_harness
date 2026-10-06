import { extractProviderFields } from "./provider-fields.js";
export const ToolState = {
    dang_gui_yeu_cau: "dang_gui_yeu_cau",
    da_gui_yeu_cau: "da_gui_yeu_cau",
    da_tiep_nhan: "da_tiep_nhan",
    da_xu_ly_va_tra_ket_qua: "da_xu_ly_va_tra_ket_qua",
} as const;

export type ToolState = typeof ToolState[keyof typeof ToolState];

export type SessionToolEvent = {
    source: string;
    type: string;
    [key: string]: unknown;
};

export type HHError = {
    source: string;
    operation: string;
    type: string;
    message: string;
    data: unknown[];
    causes: HHError[];
};

export type Result<T> =
    | { value: T; error: null }
    | { value: null; error: HHError };

const stateByEvent = {
    tool_snapshot: ToolState.da_gui_yeu_cau,
    tool_ready: ToolState.da_tiep_nhan,
    tool_call: ToolState.da_tiep_nhan,
    tool_result: ToolState.da_xu_ly_va_tra_ket_qua,
} as const;

export function createToolState() {
let checkpoint: ToolState | null = null;

function failure(message: string, data: unknown[] = []): Result<never> {
    return {
        value: null,
        error: {
            source: "event-normalizer",
            operation: "update_tool_state",
            type: "schema_error",
            message,
            data,
            causes: [],
        },
    };
}

function updateToolState(event: SessionToolEvent): Result<ToolState | null> {
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
        return failure("Tool event must be an object", [{ event }]);
    }
    if (event.type === "request_start") checkpoint = null;
    if (event.source === "provider" && event.type === "data") {
        const parsed = extractProviderFields(event);
        if (parsed.error) return parsed;
        if (parsed.value.some(delta => delta.toolCalls.length > 0)) {
            checkpoint = ToolState.dang_gui_yeu_cau;
        }
        return { value: checkpoint, error: null };
    }
    if (event.source !== "sessions") return { value: checkpoint, error: null };

    const next = stateByEvent[event.type as keyof typeof stateByEvent];
    if (next === undefined) {
        return { value: checkpoint, error: null };
    }

    if (checkpoint !== next) checkpoint = next;

    return { value: checkpoint, error: null };
}

function toolStateCheckpoint(): ToolState | null {
    return checkpoint;
}

return { updateToolState, toolStateCheckpoint };
}
const defaultState = createToolState();
export const { updateToolState, toolStateCheckpoint } = defaultState;
