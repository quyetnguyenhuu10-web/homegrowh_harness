import type { RuntimeEvent } from "./types.js";

/** Streaming payloads never cross the durable event boundary. Other packets,
 * including usage, finish markers and tool lifecycle events, remain append-only. */
export function isStreamingDelta(event: RuntimeEvent): boolean {
    if (event.source !== "provider" || event.type !== "data") return false;
    const data = event.data as { raw?: unknown } | null;
    if (data?.raw === "[DONE]") return false;
    let payload: any = data?.raw;
    if (typeof payload === "string") {
        try { payload = JSON.parse(payload); }
        catch { return false; } // Preserve malformed packets for diagnostics.
    }
    return Array.isArray(payload?.choices) && payload.choices.some((choice: any) => {
        const delta = choice?.delta;
        return delta && ["content", "reasoning", "reasoning_content", "tool_calls"]
            .some(key => delta[key] !== undefined && delta[key] !== null);
    });
}

export function requireDurableEvent(event: RuntimeEvent): void {
    if (isStreamingDelta(event)) throw {
        source: "database", operation: "persist_event", type: "validation_error",
        message: "Streaming content requires a snapshot", data: [{ type: event.type, sequence: event.sequence }], causes: [],
    };
    const data = event.data as Record<string, unknown> | null;
    const response = event.source === "provider" && ["reasoning_snapshot", "content_snapshot", "summary_snapshot"].includes(event.type);
    const tool = event.source === "sessions" && event.type === "tool_snapshot";
    const valid = !response && !tool || data !== null && typeof data === "object" && !Array.isArray(data)
        && (response ? typeof data[event.type === "reasoning_snapshot" ? "reasoning" : "content"] === "string"
            && data.phase === (event.type === "summary_snapshot" ? "summary" : "request")
            && event.references.some(ref => ref.type === "stream_id")
            : data.tool_call !== null && typeof data.tool_call === "object" && !Array.isArray(data.tool_call)
                && (typeof data.tool_index === "bigint" && data.tool_index >= 0n
                    || Number.isSafeInteger(data.tool_index) && Number(data.tool_index) >= 0));
    if (!valid) throw {
        source: "database", operation: "persist_event", type: "validation_error",
        message: "Invalid cumulative snapshot", data: [{ event }], causes: [],
    };
}
