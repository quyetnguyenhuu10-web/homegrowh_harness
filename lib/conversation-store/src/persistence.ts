import type { RuntimeEvent } from "./types.js";
import { isStreamFragment, loadDatabaseProjection, projectEvent } from "./protocol_projection.shared_leaf.js";

/** Streaming fragments are never durable; only cumulative canonical events are. */
import type { ProtocolRules, LogicalEvent } from "./protocol_projection.contract.js";

/** Streaming fragments are never durable; only cumulative canonical events are. */
export function isStreamingDelta(
    event: RuntimeEvent, protocol: ProtocolRules = loadDatabaseProjection(),
): boolean {
    if (event.source !== "provider" || event.type !== "data") return false;
    const raw = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
        ? (event.data as { raw?: unknown }).raw
        : undefined;
    if (raw === "[DONE]") return false;
    let payload: unknown = raw;
    if (typeof payload === "string") {
        try { payload = JSON.parse(payload); }
        catch { return false; } // Preserve malformed events for diagnostics.
    }
    return isStreamFragment(payload, protocol.streamDeltas);
}

/** Validate cumulative snapshots by their selected protocol rules, not vendor names. */
export function requireDurableEvent(
    event: RuntimeEvent, protocol: ProtocolRules = loadDatabaseProjection(),
): void {
    if (isStreamingDelta(event, protocol)) throw {
        source: "database", operation: "persist_event", type: "validation_error",
        message: "Streaming content requires a snapshot",
        data: [{ type: event.type, sequence: event.sequence }], causes: [],
    };
    const actions: readonly LogicalEvent[] = ["reasoning", "content", "summary", "tool_call"];
    const snapshotLike = actions.some(action => {
        const rule = protocol.events[action];
        const type = rule.match.find(condition =>
            condition.path.length === 1 && condition.path[0] === "type")?.equals;
        const source = rule.match.find(condition =>
            condition.path.length === 1 && condition.path[0] === "source")?.equals;
        return type === event.type && source === event.source;
    });
    if (!snapshotLike) return;
    const projection = projectEvent(event, protocol.events);
    const valid = projection !== null
        && (projection.action === "tool_call"
            ? typeof projection.value === "object" && projection.value !== null
                && !Array.isArray(projection.value)
                && (typeof projection.index === "bigint" && projection.index >= 0n
                    || typeof projection.index === "number"
                        && Number.isSafeInteger(projection.index) && projection.index >= 0)
            : typeof projection.value === "string"
                && event.references.some(reference => reference.type === "stream_id"));
    if (!valid) throw {
        source: "database", operation: "persist_event", type: "validation_error",
        message: "Invalid cumulative snapshot", data: [{ event }], causes: [],
    };
}
