import type { RuntimeEvent } from "./types.js";
import {
    loadDatabaseProjection, projectEvent, type DatabaseProjection, type ProtocolRules,
    type ProjectedEvent,
} from "./protocol_projection.js";
import { canonicalizeEvent } from "./canonical_event.js";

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
    return JSON.stringify([event.references.filter(reference => ["session_run_id", "session_id", "runtime_id"].includes(reference.type)), stream]);
}

function latestCompletedCompaction(
    events: RuntimeEvent[], rules: DatabaseProjection,
    projections?: readonly (ProjectedEvent | null)[],
): { finish_index: number; summary: string } | null {
    const summaries = new Map<string, string>();
    let latest: { finish_index: number; summary: string } | null = null;
    for (const [index, event] of events.entries()) {
        const stream = streamId(event);
        if (stream === null) continue;
        const projection = projections === undefined ? projectEvent(event, rules) : projections[index];
        if (projection?.action === "summary" && typeof projection.value === "string") {
            summaries.set(stream, projection.value);
        }
        if (projection?.action === "summary_finished" && summaries.has(stream)) {
            latest = { finish_index: index, summary: summaries.get(stream)! };
        }
    }
    return latest;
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
    const startIndex = compaction === null ? 0 : compaction.finish_index + 1;

    let request: RequestMessages | null = null;

    for (let index = startIndex; index < events.length; index += 1) {
        const event = events[index];
        const projected = normalized === undefined
            ? canonicalizeEvent(event, protocol) : normalized[index];
        if (projected?.action === "response_output" && Array.isArray(projected.value)) {
            request = flushRequest(messages, request);
            for (const item of projected.value) {
                const message = nativeMessage(item);
                if (message !== null) messages.push(message);
            }
            continue;
        }
        if (projected?.action === "request_start") {
            request = flushRequest(messages, request);
        }
        if (projected?.action === "declare_request") {
            request = flushRequest(messages, request);
            continue;
        }

        if (projected?.action === "user") {
            request = flushRequest(messages, request);
            if (typeof projected.content === "string") messages.push({ role: "user", content: projected.content });
            continue;
        }

        if (projected?.action === "content" || projected?.action === "reasoning") {
            const stream = streamId(event) ?? `row:${String(event.row_position ?? event.sequence)}`;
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
