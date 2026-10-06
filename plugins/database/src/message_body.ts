import type { RuntimeEvent } from "./types.js";

type Message = Record<string, unknown>;
type ProviderName = "openai" | "deepseek" | "bonsai";

type RequestMessages = {
    stream_id: string;
    content: string;
    reasoning: string;
    reasoning_content: string;
    tool_calls: unknown[];
    tool_results: Message[];
};

function objectValue(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function providerName(value: unknown): ProviderName {
    if (value === "openai" || value === "deepseek" || value === "bonsai") return value;
    throw new Error("user_message.data.provider is unsupported");
}

export function userMessageFromData(value: unknown): Message {
    const data = objectValue(value);
    if (data === null) throw new Error("user_message.data must be an object");
    const provider = providerName(data.provider);
    if (typeof data.model_id !== "string" || data.model_id.length === 0) {
        throw new Error("user_message.data.model_id must be a non-empty string");
    }
    if (typeof data.content !== "string") throw new Error("user_message.data.content must be a string");

    switch (provider) {
        case "openai":
        case "deepseek":
        case "bonsai":
            return { role: "user", content: data.content };
    }
}

export function sessionCurrentFromData(value: unknown): Message {
    const data = objectValue(value);
    if (data === null) throw new Error("user_message.data must be an object");
    const provider = providerName(data.provider);
    if (typeof data.model_id !== "string" || data.model_id.length === 0) {
        throw new Error("user_message.data.model_id must be a non-empty string");
    }
    return {
        provider,
        model_id: data.model_id,
        messages: [userMessageFromData(data)],
    };
}

function streamId(event: RuntimeEvent): string | null {
    const stream = event.references.find(reference => reference.type === "stream_id")?.value;
    if (stream === undefined) return null;
    return JSON.stringify([event.references.filter(reference => ["session_run_id", "session_id", "runtime_id"].includes(reference.type)), stream]);
}

function declaredProvider(event: RuntimeEvent): ProviderName | null {
    if (event.source !== "session_runtime" || event.type !== "command_finished") return null;
    const data = objectValue(event.data);
    if (data?.command !== "declare_request") return null;
    const provider = objectValue(data.result)?.provider;
    return provider === "openai" || provider === "deepseek" || provider === "bonsai"
        ? provider
        : null;
}

function isCompleteRequest(event: RuntimeEvent): boolean {
    return event.source === "session_runtime"
        && event.type === "command_finished"
        && objectValue(event.data)?.command === "complete_request";
}

function latestCompletedCompaction(events: RuntimeEvent[]): { finish_index: number; summary: string } | null {
    const summaries = new Map<string, string>();
    let latest: { finish_index: number; summary: string } | null = null;
    for (const [index, event] of events.entries()) {
        const data = objectValue(event.data);
        const stream = streamId(event);
        if (event.source !== "provider" || data?.phase !== "summary" || stream === null) continue;
        if (event.type === "summary_snapshot" && typeof data.content === "string") summaries.set(stream, data.content);
        if (event.type === "finished" && summaries.has(stream)) {
            latest = { finish_index: index, summary: summaries.get(stream)! };
        }
    }
    return latest;
}

function createRequest(stream: string): RequestMessages {
    return { stream_id: stream, content: "", reasoning: "", reasoning_content: "", tool_calls: [], tool_results: [] };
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

export function messageBodyFromEvents(events: RuntimeEvent[]): { messages: Message[] } {
    const compaction = latestCompletedCompaction(events);
    const messages: Message[] = compaction === null
        ? []
        : [{ role: "user", content: compaction.summary }];
    const startIndex = compaction === null ? 0 : compaction.finish_index + 1;

    let request: RequestMessages | null = null;

    for (let index = startIndex; index < events.length; index += 1) {
        const event = events[index]!;
        if (event.source === "sessions" && event.type === "request_start") {
            request = flushRequest(messages, request);
        }
        const provider = declaredProvider(event);
        if (provider !== null) {
            request = flushRequest(messages, request);
            continue;
        }

        if (event.type === "user_message") {
            request = flushRequest(messages, request);
            const data = objectValue(event.data);
            if (data !== null) {
                if (typeof data.content === "string") messages.push({ role: "user", content: data.content });
            }
            continue;
        }

        const data = objectValue(event.data);
        if (event.source === "provider" && data?.phase === "request"
            && (event.type === "content_snapshot" || event.type === "reasoning_snapshot")) {
            const stream = streamId(event) ?? `row:${String(event.row_position ?? event.sequence)}`;
            if (request !== null && request.stream_id.startsWith("turn:")) request.stream_id = stream;
            if (request !== null && request.stream_id !== stream) request = flushRequest(messages, request);
            request ??= createRequest(stream);
            if (typeof data.content === "string") request.content = data.content;
            if (typeof data.reasoning === "string") {
                request.reasoning = data.reasoning;
                request.reasoning_content = data.reasoning;
            }
            continue;
        }
        if (event.source === "sessions" && event.type === "tool_snapshot") {
            const toolCall = data?.tool_call;
            if (objectValue(toolCall) !== null) {
                request ??= createRequest(streamId(event) ?? `turn:${String(data?.turn_id)}`);
                const index = Number(data?.tool_index);
                if (Number.isSafeInteger(index) && index >= 0) request.tool_calls[index] = toolCall;
            }
            continue;
        }

        if (event.source === "sessions" && event.type === "tool_result") {
            const result = objectValue(objectValue(event.data)?.result);
            if (result !== null) {
                request ??= createRequest(`tool:${String(event.row_position ?? event.sequence)}`);
                request.tool_results.push(result);
            }
            continue;
        }

        if (isCompleteRequest(event)) request = flushRequest(messages, request);
    }

    flushRequest(messages, request);
    return { messages };
}
