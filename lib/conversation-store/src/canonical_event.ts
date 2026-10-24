import { isLogicalEvent, pathValue, projectEvent, type ProjectedEvent, type ProtocolRules } from "./protocol_projection.js";
import type { RuntimeEvent } from "./types.js";
import { isJsonObject } from "./json_object.js";

/** One normalized semantic fragment per original event row. The native
 * completed protocol object's JSON structure (not source whitespace) is
 * preserved in events.data_json for debugging.
 * HH-RAW-NORMALIZED-20261011 */
export type CanonicalEvent = ProjectedEvent & {
    version: 1;
    message?: Record<string, unknown>;
    origin: "native" | "session";
};

function object(value: unknown): Record<string, unknown> | null {
    return isJsonObject(value) ? value : null;
}

export function isCanonicalEvent(value: unknown): value is CanonicalEvent {
    return isJsonObject(value) && value.version === 1
        && (isLogicalEvent(value.action) || value.action === "response_output"
            && value.origin === "native" && Array.isArray(value.value))
        && (value.origin === "native" || value.origin === "session")
        && (value.message === undefined || isJsonObject(value.message))
        && (value.outputs === undefined || Array.isArray(value.outputs)
            && value.outputs.every(item => typeof item === "string"));
}

function completedNativeItem(event: RuntimeEvent, rules: ProtocolRules): CanonicalEvent | null {
    if (event.source !== "provider" || event.type !== "protocol_snapshot") return null;
    const payload = object(event.data);
    if (payload === null) throw new TypeError("Completed protocol snapshot must be a JSON object");
    const matches = rules.nativeSnapshots.filter(rule =>
        rule.match.every(predicate => pathValue(payload, predicate.path) === predicate.equals));
    if (matches.length > 1) throw new Error("Ambiguous completed native protocol snapshot rules");
    const rule = matches[0];
    if (rule === undefined) return null;
    const index = rule.index ? pathValue(payload, rule.index) : undefined;
    if (index !== undefined && (!Number.isSafeInteger(index) || Number(index) < 0))
        throw new TypeError("Completed native snapshot index must be a nonnegative integer");

    if (rule.action === "tool_call") {
        const id = pathValue(payload, rule.id!);
        const name = pathValue(payload, rule.name!);
        const args = pathValue(payload, rule.arguments!);
        if (typeof id !== "string" || !id
            || typeof name !== "string" || !name
            || typeof args !== "string") {
            throw new TypeError("Completed native function call is missing required fields");
        }
        const call = {
            id, type: "function",
            function: { name, arguments: args },
        };
        return {
            version: 1, origin: "native", action: "tool_call",
            value: call, index, message: { role: "assistant", tool_calls: [call] },
        };
    }
    const sourceParts = pathValue(payload, rule.parts!);
    if (!Array.isArray(sourceParts)) return null;
    const parts = sourceParts.map(part => object(part));
    if (!parts.every(part => part !== null && part.type === rule.part_type
        && typeof pathValue(part, rule.part_text!) === "string")) {
        // Unsupported multimodal / unknown fragment: keep the original only.
        return null;
    }
    const value = parts.map(part => String(pathValue(part, rule.part_text!))).join("");
    if (rule.action === "reasoning") {
        if (!value) return null;
        return {
            version: 1, origin: "native", action: "reasoning",
            value, outputs: ["reasoning", "reasoning_content"],
            message: { role: "assistant", reasoning: value, reasoning_content: value },
        };
    }
    return {
        version: 1, origin: "native", action: "content",
        value, outputs: ["content"], message: { role: "assistant", content: value },
    };
}

export function canonicalizeEvent(
    event: RuntimeEvent, rules: ProtocolRules,
): CanonicalEvent | null {
    if (event.source === "provider" && event.type === "data"
        && isJsonObject(event.data) && event.data.phase === "request"
        && typeof event.data.raw === "string") {
        let raw: unknown;
        try { raw = JSON.parse(event.data.raw); } catch { raw = null; }
        if (isJsonObject(raw) && raw.type === "response.completed"
            && isJsonObject(raw.response) && raw.response.status === "completed"
            && Array.isArray(raw.response.output)) {
            // An entire native response fits in this single semantic fragment.
            // Preserve opaque encrypted reasoning, item order and message phase.
            return { version: 1, origin: "native", action: "response_output",
                value: raw.response.output };
        }
    }
    if (event.type === "protocol_snapshot" && event.source === "provider")
        return completedNativeItem(event, rules);
    const projected = projectEvent(event, rules.events);
    if (projected === null) return null;
    let message: Record<string, unknown> | undefined;
    if (projected.action === "user" && typeof projected.content === "string")
        message = { role: "user", content: projected.content };
    else if (projected.action === "content" && typeof projected.value === "string")
        message = { role: "assistant", content: projected.value };
    else if (projected.action === "reasoning" && typeof projected.value === "string")
        message = { role: "assistant", reasoning: projected.value, reasoning_content: projected.value };
    else if (projected.action === "tool_call" && object(projected.value) !== null)
        message = { role: "assistant", tool_calls: [projected.value] };
    else if (projected.action === "tool_result" && isJsonObject(projected.value))
        message = projected.value;
    return { ...projected, version: 1, origin: "session", ...(message ? { message } : {}) };
}
