import type { RuntimeEvent } from "./types.js";
import { loadDatabaseProjection, projectEvent, isLogicalEvent, pathValue } from "./protocol_projection.shared_leaf.js";
import type { DatabaseProjection, ProtocolRules, ProjectedEvent } from "./protocol_projection.contract.js";
import type { CanonicalEvent } from "./canonical_event.contract.js";
import { isJsonObject } from "./json_object.shared_leaf.js";
import { createHash } from "node:crypto";

type Message = Record<string, unknown>;

type RequestMessages = {
    stream_id: string;
    content: string;
    reasoning: string;
    reasoning_content: string;
    tool_calls: unknown[];
    tool_results: Message[];
};

function objectValue(value: unknown): Record<string, unknown> | null {
    return isRecord(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function providerName(value: unknown): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new Error("user_message.data.provider must be a nonempty string");
}

function projectedUser(value: unknown, rules: DatabaseProjection): ProjectedEvent {
    const event: RuntimeEvent = {
        kind: "event", sequence: 0, timestamp_ms: 0,
        source: "database", level: 2, type: "user_message",
        references: [], data: value,
    };
    const projection = projectEvent(event, rules);
    if (projection?.action !== "user") throw new Error("Database user message protocol is missing");
    return projection;
}

export function userMessageFromData(
    value: unknown, rules: DatabaseProjection = loadDatabaseProjection().events,
): Message {
    const data = objectValue(value);
    if (data === null) throw new Error("user_message.data must be an object");
    const projected = projectedUser(value, rules);
    if (projected.provider !== undefined) providerName(projected.provider);
    if (typeof projected.modelId !== "string" || projected.modelId.length === 0) {
        throw new Error("user_message.data.model_id must be a non-empty string");
    }
    if (typeof projected.content !== "string") throw new Error("user_message.data.content must be a string");

    const images = data.images;
    if (images === undefined || Array.isArray(images) && images.length === 0)
        return { role: "user", content: projected.content };
    if (!Array.isArray(images) || images.length > 10)
        throw new Error("user_message.data.images must contain at most ten images");
    const parts: Message[] = [];
    if (projected.content) parts.push({ type: "input_text", text: projected.content });
    for (const entry of images) {
        if (!isRecord(entry) || typeof entry.id !== "string" || !/^[a-f0-9]{64}$/.test(entry.id)
            || typeof entry.mime !== "string" || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(entry.mime)
            || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size <= 0)
            throw new Error("Invalid stored user image attachment");
        const ext = entry.mime === "image/jpeg" ? "jpg" : entry.mime.split("/")[1];
        parts.push({ type: "input_image", image_url: "hhasset:" + entry.id + "." + ext });
    }
    return { role: "user", content: parts };
}

export function sessionCurrentFromData(
    value: unknown, rules: DatabaseProjection = loadDatabaseProjection().events,
): Message {
    const data = objectValue(value);
    if (data === null) throw new Error("user_message.data must be an object");
    const projected = projectedUser(value, rules);
    if (typeof projected.modelId !== "string" || projected.modelId.length === 0) {
        throw new Error("user_message.data.model_id must be a non-empty string");
    }
    return {
        ...(projected.provider === undefined ? {} : { provider: providerName(projected.provider) }),
        model_id: projected.modelId,
        messages: [userMessageFromData(data, rules)],
    };
}

function streamId(event: RuntimeEvent): string | null {
    const stream = event.references.find(reference => reference.type === "stream_id")?.value;
    if (stream === undefined) return null;
    return JSON.stringify([event.references.filter(reference =>
        ["session_run_id", "session_id", "runtime_id", "loop_id"].includes(reference.type)), stream]);
}

function latestCompletedCompaction(
    events: RuntimeEvent[], rules: DatabaseProjection,
    projections?: readonly (ProjectedEvent | null)[],
): { finish_index: number; summary: string; stream: string } | null {
    const summaries = new Map<string, string>();
    let latest: { finish_index: number; summary: string; stream: string } | null = null;
    for (const [index, event] of events.entries()) {
        const stream = streamId(event);
        if (stream === null) continue;
        const projection = projections === undefined ? projectEvent(event, rules) : projections[index];
        if (projection?.action === "summary" && typeof projection.value === "string") {
            summaries.set(stream, projection.value);
        }
        if (projection?.action === "summary_finished" && summaries.has(stream)) {
            latest = { finish_index: index, summary: summaries.get(stream)!, stream };
        }
    }
    return latest;
}

/** Native Session emits the exact surviving session_current immediately after
 * a successful compaction and before the next provider response. This event
 * is the only durable authority for the pre-compaction current messages.
 * Earlier tool events are insufficient to reconstruct native RAM state. */
function compactionCurrentSnapshot(
    events: RuntimeEvent[], compaction: { finish_index: number; stream: string },
    rules: DatabaseProjection, projections?: readonly (ProjectedEvent | null)[],
): { snapshot_index: number; messages: Message[] } | null {
    const finish = events[compaction.finish_index];
    const loopId = finish.references.find(ref => ref.type === "loop_id")?.value;
    if (!loopId) return null;
    for (let index = compaction.finish_index + 1; index < events.length; index += 1) {
        const event = events[index];
        const projected = projections === undefined ? projectEvent(event, rules) : projections[index];
        if (projected?.action === "compaction_session_current") {
            if (streamId(event) !== compaction.stream) continue;
            const data = objectValue(event.data);
            if (data?.loop_id !== loopId || !Array.isArray(projected.value)) {
                throw {
                    source: "database", operation: "read_message_body", type: "validation_error",
                    message: "Invalid compaction session current snapshot",
                    data: [{ row_position: event.row_position ?? event.sequence }],
                    causes: [],
                };
            }
            const result: Message[] = [];
            const sourceMessages: unknown[] = projected.value;
            for (const message of sourceMessages) {
                if (!isRecord(message) || typeof message.role !== "string"
                    || message.role.length === 0) {
                    throw {
                        source: "database", operation: "read_message_body", type: "validation_error",
                        message: "Invalid compaction session current snapshot",
                        data: [{ row_position: event.row_position ?? event.sequence }],
                        causes: [],
                    };
                }
                result.push(message);
            }
            return { snapshot_index: index, messages: result };
        }
        // A current snapshot must precede the first historical item produced
        // by the new Request. A late snapshot cannot rewrite already-replayed
        // output, even if its loop_id happens to match.
        if (projected !== null && [
            "user", "response_output", "content", "reasoning", "tool_call",
            "tool_result", "generated_image", "summary", "summary_finished",
        ].includes(projected.action)) break;
    }
    return null;
}

function createRequest(stream: string): RequestMessages {
    return { stream_id: stream, content: "", reasoning: "", reasoning_content: "", tool_calls: [], tool_results: [] };
}

function turnStream(value: unknown): string {
    if (value !== undefined && typeof value !== "string"
        && typeof value !== "number" && typeof value !== "bigint") {
        throw {
            source: "database", operation: "read_message_body", type: "validation_error",
            message: "Tool snapshot turn_id must be a string or number when present",
            data: [{ turn_id: value }], causes: [],
        };
    }
    return `turn:${String(value)}`;
}

function flushRequest(messages: Message[], request: RequestMessages | null): null {
    if (request === null) return null;
    if (request.content.length > 0 || request.reasoning.length > 0
        || request.reasoning_content.length > 0 || request.tool_calls.length > 0) {
        const assistant: Message = { role: "assistant" };
        if (request.content.length > 0) assistant.content = request.content;
        if (request.reasoning.length > 0) assistant.reasoning = request.reasoning;
        if (request.reasoning_content.length > 0) assistant.reasoning_content = request.reasoning_content;
        if (request.tool_calls.length > 0) assistant.tool_calls = request.tool_calls.filter(call => call !== undefined);
        // Reasoning-only history must expose the modern field while keeping the legacy payload.
        if (request.content.length === 0 && request.tool_calls.length === 0
            && request.reasoning.length === 0 && request.reasoning_content.length > 0) {
            assistant.reasoning = request.reasoning_content;
        }
        messages.push(assistant);
    }
    messages.push(...request.tool_results);
    return null;
}

function acceptSnapshot(
    request: RequestMessages, projection: ProjectedEvent,
): void {
    if (typeof projection.value !== "string" || !projection.outputs) return;
    for (const key of projection.outputs) {
        if (key === "content" || key === "reasoning" || key === "reasoning_content") {
            request[key] = projection.value;
        }
    }
}

/** Canonical counterpart of the exact Responses output item. Keep the raw
 * object for stateless replay and separately expose generic fields for other
 * endpoint adapters, without manufacturing reasoning text. */
function nativeMessage(item: unknown): Message | null {
    if (!isRecord(item) || typeof item.type !== "string") return null;
    const message: Message = { role: "assistant", response_item: item };
    if (item.type === "message" && item.role === "assistant") {
        if (Array.isArray(item.content)) {
            message.content = item.content.map((part: unknown) => isRecord(part)
                && part.type === "output_text" && typeof part.text === "string"
                ? part.text : "").join("");
        }
        if (typeof item.phase === "string") message.phase = item.phase;
    } else if (item.type === "function_call" && typeof item.call_id === "string"
        && typeof item.name === "string" && typeof item.arguments === "string") {
        message.tool_calls = [{ id: item.call_id, type: "function",
            function: { name: item.name, arguments: item.arguments } }];
    }
    return message;
}

/** A model-produced asset is a historical assistant image, never a user upload.
 * Preserve only its content-addressed reference until the native Request DSL
 * materializes the bytes. This path also covers image-only provider responses. */
function generatedImageMessage(value: unknown): Message {
    if (!Array.isArray(value) || value.length === 0)
        throw new TypeError("Generated image history requires a nonempty images array");
    const parts: Message[] = value.map(image => {
        if (!isRecord(image) || typeof image.id !== "string"
            || !/^[a-f0-9]{64}$/.test(image.id)
            || typeof image.mime !== "string"
            || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mime)
            || !Number.isSafeInteger(image.size) || typeof image.size !== "number" || image.size <= 0)
            throw new TypeError("Invalid generated image history asset metadata");
        const extension = image.mime === "image/jpeg" ? "jpg" : image.mime.slice(6);
        return { type: "input_image", image_url: `hhasset:${image.id}.${extension}` };
    });
    return { role: "assistant", content: parts };
}

export function messageBodyFromEvents(
    events: RuntimeEvent[], protocol: ProtocolRules = loadDatabaseProjection(),
    normalized?: readonly (ProjectedEvent | null)[],
): { messages: Message[] } {
    const rules = protocol.events;
    if (normalized !== undefined && normalized.length !== events.length)
        throw new Error("Normalized event count differs from raw event count");
    const compaction = latestCompletedCompaction(events, rules, normalized);
    const messages: Message[] = compaction === null
        ? []
        : [{ role: "user", content: compaction.summary }];
    const currentSnapshot = compaction === null ? null
        : compactionCurrentSnapshot(events, compaction, rules, normalized);
    if (currentSnapshot !== null) messages.push(...currentSnapshot.messages);
    const startIndex = currentSnapshot !== null ? currentSnapshot.snapshot_index + 1
        : compaction === null ? 0 : compaction.finish_index + 1;

    let request: RequestMessages | null = null;
    // A Session content_snapshot may arrive *after* response.completed. The
    // native output has already been added to history in that case; the late
    // snapshot is only a view of the same assistant text, not another reply.
    let lastNativeContent: { stream: string; text: string } | null = null;

    for (let index = startIndex; index < events.length; index += 1) {
        const event = events[index];
        const projected = normalized === undefined
            ? canonicalizeEvent(event, protocol) : normalized[index];
        if (projected?.action === "response_output" && Array.isArray(projected.value)) {
            // An empty provider payload carries no canonical message and must
            // never invalidate a Session-owned content or reasoning snapshot.
            const native = projected.value.map(nativeMessage).filter(
                (item): item is Message => item !== null);
            if (native.length === 0) continue;
            // If a native item and the Session snapshot describe the same
            // request, retain the authoritative Session text on that same
            // canonical message and preserve the opaque provider item intact.
            // No Session content is discarded based on provider output shape.
            if (request !== null && request.stream_id === streamId(event)) {
                for (const message of native) {
                    const item = message.response_item;
                    if (!isRecord(item)) continue;
                    if (item.type === "message" && item.role === "assistant" && request.content) {
                        message.content = request.content;
                        request.content = "";
                    }
                    if (item.type === "reasoning" && (request.reasoning || request.reasoning_content)) {
                        if (request.reasoning) message.reasoning = request.reasoning;
                        if (request.reasoning_content) message.reasoning_content = request.reasoning_content;
                        request.reasoning = "";
                        request.reasoning_content = "";
                    }
                }
            }
            request = flushRequest(messages, request);
            messages.push(...native);
            const stream = streamId(event);
            const nativeText = native.filter(message => isRecord(message.response_item)
                && message.response_item.type === "message"
                && typeof message.content === "string").map(message => message.content).join("");
            lastNativeContent = stream !== null && nativeText.length > 0
                ? { stream, text: nativeText } : null;
            continue;
        }
        if (projected?.action === "generated_image") {
            // Compatibility for events normalized with the old DSL: running,
            // generating and failed UI states had been saved as image actions
            // even though they contain no historical assistant image. Never
            // flush the active request for a status-only event.
            if (Array.isArray(projected.value) && projected.value.length === 0
                && isRecord(event.data)
                && (event.data.status === "running" || event.data.status === "generating"
                    || event.data.status === "failed")) continue;
            request = flushRequest(messages, request);
            messages.push(generatedImageMessage(projected.value));
            continue;
        }
        if (projected?.action === "request_start") {
            lastNativeContent = null;
            request = flushRequest(messages, request);
        }
        if (projected?.action === "declare_request") {
            request = flushRequest(messages, request);
            continue;
        }

        if (projected?.action === "user") {
            lastNativeContent = null;
            request = flushRequest(messages, request);
            if (typeof projected.content === "string") messages.push({ role: "user", content: projected.content });
            continue;
        }

        if (projected?.action === "content" || projected?.action === "reasoning") {
            const stream = streamId(event) ?? `row:${String(event.row_position ?? event.sequence)}`;
            if (projected.action === "content" && typeof projected.value === "string"
                && lastNativeContent?.stream === stream
                && lastNativeContent.text === projected.value) continue;
            if (request !== null && request.stream_id.startsWith("turn:")) request.stream_id = stream;
            if (request !== null && request.stream_id !== stream) request = flushRequest(messages, request);
            request ??= createRequest(stream);
            acceptSnapshot(request, projected);
            continue;
        }
        if (projected?.action === "tool_call") {
            const toolCall = projected.value;
            if (objectValue(toolCall) !== null) {
                const stream = streamId(event);
                const requestStream = stream ?? turnStream(projected.turnId);
                // Each Responses request starts output_index at zero again.
                // Do not let a later request overwrite tool_calls[0] from an
                // earlier request just because both share one DB history.
                // Tool results belong to an earlier request: a subsequent
                // tool call must begin a new assistant row.
                if (request !== null && request.tool_results.length > 0)
                    request = flushRequest(messages, request);
                if (stream !== null) {
                    // Session snapshots may create a provisional turn group
                    // before their native provider snapshot is observed.
                    if (request !== null && request.stream_id.startsWith("turn:"))
                        request.stream_id = stream;
                    if (request !== null && request.stream_id !== stream)
                        request = flushRequest(messages, request);
                } else if (request?.stream_id.startsWith("turn:")
                    && projected.turnId !== undefined
                    && request.stream_id !== requestStream) {
                    request = flushRequest(messages, request);
                }
                request ??= createRequest(requestStream);
                const toolIndex = Number(projected.index);
                if (Number.isSafeInteger(toolIndex) && toolIndex >= 0) request.tool_calls[toolIndex] = toolCall;
            }
            continue;
        }

        if (projected?.action === "tool_result") {
            const result = objectValue(projected.value);
            if (result !== null) {
                request ??= createRequest(`tool:${String(event.row_position ?? event.sequence)}`);
                request.tool_results.push(result);
            }
            continue;
        }

        if (projected?.action === "complete_request") request = flushRequest(messages, request);
    }

    flushRequest(messages, request);
    return { messages };
}

/** Assemble persisted canonical fragments and filter only duplicate native
 * identities before building message bodies. Both DB and RAM projections use
 * this same conversion, so its owner is the message-body implementation. */
export function historyFromNormalizedEvents(
    events: RuntimeEvent[], fragments: readonly (CanonicalEvent | null)[],
    rules: ProtocolRules,
): { messages: Array<Record<string, unknown>> } {
    if (events.length !== fragments.length)
        throw new Error("Raw and normalized event counts differ");

    const nativeCalls = new Set<string>();
    const nativeImageResults = new Set<string>();
    for (let index = 0; index < events.length; index++) {
        const fragment = fragments[index];
        if (fragment?.origin !== "native") continue;
        if (fragment.action === "response_output" && Array.isArray(fragment.value)) {
            for (const raw of fragment.value) {
                if (isJsonObject(raw) && raw.type === "function_call"
                    && typeof raw.call_id === "string") nativeCalls.add(raw.call_id);
                if (isJsonObject(raw) && raw.type === "image_generation_call"
                    && typeof raw.result === "string" && raw.result.length > 0) {
                    if (typeof raw.id === "string" && raw.id.length > 0) nativeImageResults.add(raw.id);
                    else nativeImageResults.add(createHash("sha256")
                        .update(Buffer.from(raw.result, "base64")).digest("hex"));
                }
            }
        }
        if (fragment.action === "tool_call") {
            const value = fragment.value;
            if (isJsonObject(value) && typeof value.id === "string") nativeCalls.add(value.id);
        }
    }

    const projections: Array<ProjectedEvent | null> = fragments.map((fragment, index) => {
        if (fragment === null) return null;
        if (fragment.origin === "session") {
            if (fragment.action === "generated_image"
                && isJsonObject(events[index].data)
                && typeof events[index].data.output_item_id === "string"
                && nativeImageResults.has(events[index].data.output_item_id)) return null;
            if (fragment.action === "tool_call") {
                const value = fragment.value;
                if (isJsonObject(value) && typeof value.id === "string" && nativeCalls.has(value.id)) return null;
            }
        }
        return fragment;
    });

    return messageBodyFromEvents(events, rules, projections);
}

// Canonical event normalization and message-body history are one immutable projection owner.
/** One normalized semantic fragment per original event row. The native
 * completed protocol object's JSON structure (not source whitespace) is
 * preserved in events.data_json for debugging.
 * HH-RAW-NORMALIZED-20261011 */
export type { CanonicalEvent } from "./canonical_event.contract.js";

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

/** Interpret provider completion exclusively through the database event DSL.
 * The native Session's reconciled output (if present) is authoritative; raw
 * terminal output remains the backward-compatible choice for old event logs. */
export function nativeResponseFragment(event: RuntimeEvent, rules: ProtocolRules): CanonicalEvent | null {
    const spec = rules.nativeResponse;
    if (!spec || !spec.match.every(rule => pathValue(event, rule.path) === rule.equals)) return null;
    const raw = pathValue(event, spec.json);
    if (typeof raw !== "string") return null;
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return null; }
    const matches = spec.cases.filter(rule =>
        rule.match.every(predicate => pathValue(payload, predicate.path) === predicate.equals));
    if (matches.length > 1) throw new Error("Ambiguous native response event projection");
    const selected = matches[0];
    if (!selected) return null;
    const terminal = pathValue(payload, selected.value);
    if (!Array.isArray(terminal)) return null;
    const authoritative = pathValue(event, spec.authoritativeOutput);
    if (authoritative !== undefined && (!Array.isArray(authoritative)
        || authoritative.some(entry => !isJsonObject(entry) || typeof entry.type !== "string")))
        throw new Error("Invalid native response output snapshot");
    return { version: 1, origin: "native", action: selected.action,
        value: authoritative ?? terminal };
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
    const response = nativeResponseFragment(event, rules);
    if (response !== null) return response;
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
