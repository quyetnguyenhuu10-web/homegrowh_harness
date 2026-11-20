import { isJsonObject } from "./json_object.shared_leaf.js";

type Message = Record<string, unknown>;

/** Validate canonical replay boundaries without inventing tool output. An unfinished
 * call means the recorded history is incomplete; the caller must report it
 * through its existing error channel instead of sending fabricated text to
 * a model. Native Responses items from one response may precede their results.
 */
export function assertCompleteToolResults(messages: readonly Message[]): Message[] {
    const pending = new Set<string>();

    const requireCompleted = (): void => {
        if (pending.size === 0) return;
        const callIds = [...pending];
        throw {
            source: "database", operation: "validate_tool_history", type: "protocol_error",
            message: `Thiếu kết quả tool trong lịch sử hội thoại (call_id: ${callIds.join(", ")}). Không thể tiếp tục gửi model.`,
            data: [{ call_ids: callIds }], causes: [],
        };
    };

    for (const message of messages) {
        // Native Responses output items of the same model response are ordered
        // but not necessarily grouped by type; never close a pending call
        // just because reasoning/commentary precedes its tool result.
        if (message.role !== "tool" && pending.size > 0
            && !isJsonObject(message.response_item)) requireCompleted();
        if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
            for (const candidate of message.tool_calls) {
                if (!isJsonObject(candidate) || typeof candidate.id !== "string" || !candidate.id)
                    continue;
                pending.add(candidate.id);
            }
        } else if (message.role === "tool" && typeof message.tool_call_id === "string") {
            pending.delete(message.tool_call_id);
        }
    }
    requireCompleted();
    return [...messages];
}
