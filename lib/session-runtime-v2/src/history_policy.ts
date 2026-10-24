/**
 * Project canonical DB history into the model-facing history without mutating
 * the persisted messages. This is a replay policy, not a DB persistence policy.
 *
 * includeThinking=true: retain existing thinking fields IF PRESENT; absence
 *                       is valid and never triggers synthesis or an error.
 * includeThinking=false: omit thinking fields (and thinking-only assistant rows).
 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function projectThinkingHistory(
    messages: unknown[],
    includeThinking: boolean,
): unknown[] {
    if (includeThinking) return messages;
    return messages.flatMap(message => {
        if (!isRecord(message))
            return [message];
        const record = message;
        if (record.role !== "assistant") return [message];
        if (isRecord(record.response_item) && record.response_item.type === "reasoning")
            return [];

        const hadThinking = ["reasoning", "reasoning_content", "reasoning_details"]
            .some(key => Object.hasOwn(record, key));
        if (!hadThinking) return [message];

        const result = { ...record };
        delete result.reasoning;
        delete result.reasoning_content;
        delete result.reasoning_details;

        const hasContent = result.content !== undefined
            && result.content !== null && result.content !== "";
        const hasCalls = Array.isArray(result.tool_calls)
            ? result.tool_calls.length > 0
            : result.tool_calls !== undefined && result.tool_calls !== null;
        const hasOtherPayload = Object.entries(result).some(([key, value]) =>
            key !== "role" && key !== "content" && key !== "tool_calls"
            && value !== undefined && value !== null);

        // A thinking-only row cannot become an empty assistant message.
        return !hasContent && !hasCalls && !hasOtherPayload ? [] : [result];
    });
}

export function projectThinkingCurrent(
    current: Record<string, unknown>,
    includeThinking: boolean,
): Record<string, unknown> {
    if (includeThinking) return current;
    if (!Array.isArray(current.messages))
        throw new Error("session_current.messages must be an array");
    return { ...current, messages: projectThinkingHistory(current.messages, false) };
}
