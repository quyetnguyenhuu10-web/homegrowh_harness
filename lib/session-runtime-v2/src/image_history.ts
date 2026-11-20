/** Model-facing image policy. Never mutate canonical rows retained by Database. */
const imageTools = new Set(["view_image", "ComputerScreenshotWindow"]);

type RecordValue = Record<string, unknown>;

function record(value: unknown): value is RecordValue {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isImageTool(name: unknown): boolean {
    return typeof name === "string" && imageTools.has(name);
}

function imagePart(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(imagePart);
    if (!record(value)) return false;
    if (value.type === "input_image" || value.type === "image_url"
        || value.kind === "image_asset") return true;
    return Object.values(value).some(imagePart);
}

function imageResult(content: unknown): boolean {
    if (typeof content !== "string") return imagePart(content);
    if (content.startsWith("data:image/")) return true;
    const text = content.trimStart();
    if (!text.startsWith("{") && !text.startsWith("[")) return false;
    try {
        return imagePart(JSON.parse(text) as unknown);
    } catch {
        return false;
    }
}

function toolName(call: unknown): unknown {
    if (!record(call) || !record(call.function)) return undefined;
    return call.function.name;
}

function imageToolResult(message: RecordValue): boolean {
    if (imageResult(message.content)) return true;
    if (typeof message.content !== "string") return false;
    try {
        const payload: unknown = JSON.parse(message.content);
        return record(payload) && isImageTool(payload.tool);
    } catch {
        return false;
    }
}

/** Remove image-producing call/result pairs across replay history and current Send.
 * A result may be separated from its call by another message or the history/current boundary.
 * Keep unrelated calls in the same assistant row and preserve their original identities.
 */
export function projectImageHistory(
    history: unknown[], current: RecordValue, imageEnabled: boolean,
): { history: unknown[]; current: RecordValue } {
    if (imageEnabled) return { history, current };
    if (!Array.isArray(current.messages)) throw new Error("session_current.messages must be an array");

    const currentMessages: unknown[] = current.messages;
    const all = [...history, ...currentMessages];
    const removedIds = new Set<string>();
    for (const message of all) {
        if (!record(message)) continue;
        if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
                if (record(call) && typeof call.id === "string" && isImageTool(toolName(call)))
                    removedIds.add(call.id);
            }
        }
        if (message.role === "tool" && typeof message.tool_call_id === "string"
            && imageToolResult(message)) removedIds.add(message.tool_call_id);
    }

    const project = (messages: unknown[]): unknown[] => messages.flatMap(message => {
        if (!record(message)) return [message];
        let row: RecordValue = message;
        // A completed model image is not an ordinary function call. Do not
        // replay an opaque native image output to a text-only model.
        if (message.role === "assistant" && record(message.response_item)
            && message.response_item.type === "image_generation_call") return [];
        if (message.role === "tool") {
            // Also suppress orphaned image results that cannot be paired by ID.
            if ((typeof message.tool_call_id === "string" && removedIds.has(message.tool_call_id))
                || imageToolResult(message)) return [];
            return [message];
        }
        if (message.role === "assistant" && Array.isArray(message.content)) {
            const content = message.content.filter(part => !imagePart(part));
            if (content.length !== message.content.length) {
                if (content.length === 0 && !Array.isArray(message.tool_calls)) return [];
                row = { ...message, ...(content.length ? { content } : { content: undefined }) };
            }
        }
        if (row.role !== "assistant" || !Array.isArray(row.tool_calls)) return [row];
        const calls = row.tool_calls.filter(call => !isImageTool(toolName(call))
            && !(record(call) && typeof call.id === "string" && removedIds.has(call.id)));
        if (calls.length === row.tool_calls.length) return [row];
        const result = { ...row };
        if (calls.length > 0) result.tool_calls = calls;
        else delete result.tool_calls;
        // An assistant row containing only the excluded calls has no model content.
        if (calls.length === 0 && ["content", "reasoning", "reasoning_content", "reasoning_details"]
            .every(key => result[key] === undefined || result[key] === null || result[key] === "")) return [];
        return [result];
    });

    return { history: project(history), current: { ...current, messages: project(current.messages) } };
}
