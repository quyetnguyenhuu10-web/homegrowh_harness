import { messageBodyFromEvents } from "./message_body.js";
import type { CanonicalEvent } from "./canonical_event.js";
import type { ProtocolRules, ProjectedEvent } from "./protocol_projection.js";
import type { RuntimeEvent } from "./types.js";
import { isJsonObject } from "./json_object.js";

/** Reassemble shared history using the *stored per-event normalized column*.
 * Raw Session events are kept only for their ordering and stream references.
 * A completed provider-native snapshot wins over the same Session-derived
 * snapshot; native and Session tool call IDs are compared to avoid duplicates.
 */
export function historyFromNormalizedEvents(
    events: RuntimeEvent[], fragments: readonly (CanonicalEvent | null)[],
    rules: ProtocolRules,
): { messages: Array<Record<string, unknown>> } {
    if (events.length !== fragments.length)
        throw new Error("Raw and normalized event counts differ");

    const nativeText = new Set<string>();
    const nativeReasoning = new Set<string>();
    const nativeCalls = new Set<string>();
    const streamKey = (event: RuntimeEvent): string | null => {
        const stream = event.references.find(ref => ref.type === "stream_id")?.value;
        return stream === undefined ? null : JSON.stringify([
            event.references.filter(ref =>
                ["session_run_id", "session_id", "runtime_id"].includes(ref.type)), stream,
        ]);
    };

    for (let index = 0; index < events.length; index++) {
        const fragment = fragments[index];
        if (fragment?.origin !== "native") continue;
        const stream = streamKey(events[index]);
        if (fragment.action === "response_output" && Array.isArray(fragment.value)) {
            if (stream !== null) {
                nativeText.add(stream);
                nativeReasoning.add(stream);
            }
            for (const raw of fragment.value) {
                if (isJsonObject(raw) && raw.type === "function_call"
                    && typeof raw.call_id === "string") nativeCalls.add(raw.call_id);
            }
        }
        if (fragment.action === "content" && stream !== null) nativeText.add(stream);
        if (fragment.action === "reasoning" && stream !== null) nativeReasoning.add(stream);
        if (fragment.action === "tool_call") {
            const value = fragment.value;
            if (isJsonObject(value) && typeof value.id === "string") nativeCalls.add(value.id);
        }
    }

    const projections: Array<ProjectedEvent | null> = fragments.map((fragment, index) => {
        if (fragment === null) return null;
        if (fragment.origin === "session") {
            const stream = streamKey(events[index]);
            if (stream !== null
                && (fragment.action === "content" && nativeText.has(stream)
                    || fragment.action === "reasoning" && nativeReasoning.has(stream)))
                return null;
            if (fragment.action === "tool_call") {
                const value = fragment.value;
                if (isJsonObject(value) && typeof value.id === "string" && nativeCalls.has(value.id)) return null;
            }
        }
        return fragment;
    });

    return messageBodyFromEvents(events, rules, projections);
}
