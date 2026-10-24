import { isJsonObject } from "./json_object.js";

type Message = Record<string, unknown>;

/** Restore a protocol-complete transcript only after a newer unanswered user
 * message establishes a new Send boundary. The raw event log stays immutable.
 * A native call persisted by a cancelled/failed previous Send may lack a tool
 * result. Represent that absence as an explicit correlated ERROR tool message
 * rather than presenting it to the vendor as an unanswered function call.
 *
 * This operates on the same canonical role=tool path as genuine tool_result
 * events; no output is inserted while the active Send is still in flight.
 */
export function reconcileStaleToolResults(messages: readonly Message[]): Message[] {
    const repaired: Message[] = [];
    const pending = new Map<string, string>();

    const appendUnfinished = (): void => {
        for (const [id, name] of pending) {
            const error = {
                source: "database", operation: "replay_unfinished_call",
                type: "unavailable", message: "Tool result was not recorded before next Send",
                data: [{ call_id: id, tool_name: name, persisted: false }], causes: [],
            };
            repaired.push({
                role: "tool", tool_call_id: id,
                content: JSON.stringify({
                    version: 1, tool: "unresolved", call_id: id,
                    results: [{ ok: false, value: null, error }],
                }),
            });
        }
        pending.clear();
    };

    for (const message of messages) {
        // A new model response or user turn cannot be followed by outputs from
        // an earlier request. Missing outputs belong immediately before it.
        // A native Responses output is an ORDERED sequence of multiple items;
        // reasoning, commentary and function calls can precede all tool results.
        // They belong to one request and must not trigger synthetic missing outputs.
        if (message.role !== "tool" && pending.size > 0
            && !isJsonObject(message.response_item)) appendUnfinished();
        repaired.push(message);
        if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
            for (const candidate of message.tool_calls) {
                if (!isJsonObject(candidate) || typeof candidate.id !== "string" || !candidate.id)
                    continue;
                const name = isJsonObject(candidate.function) && typeof candidate.function.name === "string"
                    ? candidate.function.name : "unknown";
                pending.set(candidate.id, name);
            }
        } else if (message.role === "tool" && typeof message.tool_call_id === "string") {
            pending.delete(message.tool_call_id);
        }
    }
    appendUnfinished();
    return repaired;
}
