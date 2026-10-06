import {
    ResponseState,
    ToolState,
    updateResponseState,
    updateToolState,
    type SessionEvent,
    type SessionToolEvent,
} from "../src/index.ts";

const delayMs = Number(process.env.HH_TEST_DELAY_MS ?? "900");
const iterationLimit = process.env.HH_TEST_ITERATIONS === undefined
    ? null
    : Number(process.env.HH_TEST_ITERATIONS);

function sleep(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}

class StatusBar {
    readonly #frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    #frame = 0;
    #text = "Starting request";
    #liveLine: string | null = null;
    #timer: ReturnType<typeof setInterval> | null = null;
    #visible = false;

    start(): void {
        if (this.#timer !== null) return;
        this.#visible = true;
        this.#render();
        this.#timer = setInterval(() => {
            this.#frame = (this.#frame + 1) % this.#frames.length;
            this.#render();
        }, 80);
    }

    set(text: string): void {
        this.#text = text;
        this.#visible = true;
        this.#render();
    }

    push(text: string, nextText?: string): void {
        if (this.#visible) process.stdout.write("\r\x1b[2K");
        process.stdout.write(`${text}\n`);
        if (nextText !== undefined) this.#text = nextText;
        this.#visible = true;
        this.#render();
    }

    beginLiveLine(text: string): void {
        if (this.#liveLine !== null) throw new Error("A live tool line already exists");
        if (this.#visible) process.stdout.write("\r\x1b[2K");
        this.#liveLine = text;
        process.stdout.write(`${text}\n`);
        this.#visible = true;
        this.#render();
    }

    updateLiveLine(text: string): void {
        if (this.#liveLine === null) throw new Error("No live tool line exists");
        this.#liveLine = text;
        this.#renderLiveLine();
        this.#render();
    }

    finishLiveLine(text: string): void {
        if (this.#liveLine === null) throw new Error("No live tool line exists");
        process.stdout.write(`\x1b[1A\r\x1b[2K${text}\x1b[1B\r`);
        this.#liveLine = null;
        this.#render();
    }

    stop(finalText?: string): void {
        if (this.#timer !== null) clearInterval(this.#timer);
        this.#timer = null;
        if (finalText !== undefined) {
            this.#text = finalText;
            this.#visible = true;
        }
        if (this.#visible) process.stdout.write(`\r\x1b[2K${this.#text}\n`);
    }

    #render(): void {
        if (!this.#visible) return;
        process.stdout.write(`\r\x1b[2K${this.#frames[this.#frame]} ${this.#text}`);
    }

    #renderLiveLine(): void {
        if (!this.#visible || this.#liveLine === null) return;
        process.stdout.write(
            `\x1b[1A\r\x1b[2K${this.#liveLine}\x1b[1B\r`,
        );
    }
}

function providerDelta(delta: Record<string, unknown>, deltaSequence: number): SessionEvent {
    return {
        source: "provider",
        type: "data",
        data: {
            phase: "request",
            delta_sequence: deltaSequence,
            raw: JSON.stringify({
                choices: [{ index: 0, delta }],
            }),
        },
    };
}

function requestEvents(requestId: number, failed: boolean): SessionEvent[] {
    const callId = `call_${requestId}`;
    const rawToolCall = {
        id: callId,
        type: "function",
        function: {
            name: "read_file",
            arguments: JSON.stringify({ path: `request-${requestId}.txt` }),
        },
    };
    const canonicalToolCall = {
        ...rawToolCall,
        function: {
            ...rawToolCall.function,
            arguments: { path: `request-${requestId}.txt` },
        },
    };

    const events: SessionEvent[] = [
        {
            source: "sessions",
            type: "request_start",
            data: { turn_id: requestId, delta_sequence: 1 },
        },
        providerDelta({ reasoning_content: `thinking request ${requestId} ` }, 0),
        providerDelta({ reasoning_content: "and choosing a tool" }, 1),
        {
            source: "provider",
            type: "reasoning_snapshot",
            data: {
                phase: "request",
                response: "reasoning",
                reasoning: `thinking request ${requestId} and choosing a tool`,
            },
        },
        {
            source: "sessions",
            type: "tool_snapshot",
            data: {
                turn_id: requestId,
                tool_index: 0,
                tool_call: rawToolCall,
                ready: false,
            },
        },
        {
            source: "sessions",
            type: "tool_ready",
            data: {
                turn_id: requestId,
                tool_index: 0,
                tool_call: rawToolCall,
            },
        },
        {
            source: "sessions",
            type: "tool_call",
            data: {
                call_id: callId,
                tool_call: canonicalToolCall,
            },
        },
        {
            source: "sessions",
            type: "tool_result",
            data: {
                call_id: callId,
                result: {
                    role: "tool",
                    tool_call_id: callId,
                    content: `result for request ${requestId}`,
                },
            },
        },
        providerDelta({ content: `reply request ${requestId} ` }, 2),
        providerDelta({ content: "after tool result" }, 3),
        {
            source: "provider",
            type: "content_snapshot",
            data: {
                phase: "request",
                response: "content",
                content: `reply request ${requestId} after tool result`,
            },
        },
    ];

    events.push(failed
        ? {
            source: "sessions",
            type: "request_failed",
            data: {
                turn_id: requestId,
                error: {
                    source: "provider",
                    operation: "request",
                    type: "test_error",
                    message: `simulated failure for request ${requestId}`,
                    data: [],
                    causes: [],
                },
            },
        }
        : {
            source: "sessions",
            type: "request_finished",
            data: { turn_id: requestId },
        });

    return events;
}

function isToolEvent(event: SessionEvent): event is SessionToolEvent {
    return event.source === "sessions"
        && (event.type === "tool_snapshot"
            || event.type === "tool_ready"
            || event.type === "tool_call"
            || event.type === "tool_result");
}

function responseLabel(state: string | null): string | null {
    switch (state) {
        case ResponseState.dang_suy_nghi: return "Thinking";
        case ResponseState.dang_tra_loi: return "Replying";
        case ResponseState.da_xay_ra_loi: return "Request failed";
        default: return null;
    }
}

function toolLabel(state: string): string {
    switch (state) {
        case ToolState.dang_gui_yeu_cau: return "Sending tool request to runtime";
        case ToolState.da_gui_yeu_cau: return "Tool request sent to runtime";
        case ToolState.da_tiep_nhan: return "Runtime accepted tool request";
        case ToolState.da_xu_ly_va_tra_ket_qua: return "Tool completed and returned result";
        default: return state;
    }
}

function objectValue(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function snapshotText(event: SessionEvent): string | null {
    const data = objectValue(event.data);
    if (data === null) return null;
    if (event.source === "provider" && event.type === "reasoning_snapshot"
        && typeof data.reasoning === "string") {
        return data.reasoning;
    }
    if (event.source === "provider" && event.type === "content_snapshot"
        && typeof data.content === "string") {
        return data.content;
    }
    if (event.source === "provider" && event.type === "summary_snapshot"
        && typeof data.content === "string") {
        return data.content;
    }
    return null;
}

const toolCalls = new Map<string, unknown>();

function rememberToolCall(event: SessionEvent): void {
    const data = objectValue(event.data);
    if (data === null || !Object.hasOwn(data, "tool_call")) return;
    const call = objectValue(data.tool_call);
    const callId = typeof data.call_id === "string"
        ? data.call_id
        : call !== null && typeof call.id === "string" ? call.id : null;
    if (callId !== null) toolCalls.set(callId, data.tool_call);
}

function fullToolText(event: SessionEvent): string {
    const data = objectValue(event.data);
    const callId = data !== null && typeof data.call_id === "string" ? data.call_id : "unknown";
    const toolCall = toolCalls.get(callId) ?? null;
    return JSON.stringify(toolCall);
}

function applyEvent(bar: StatusBar, event: SessionEvent): void {
    const response = updateResponseState(event);
    if (response.error !== null) {
        bar.set(`Normalizer schema error: ${response.error.message}`);
        return;
    }

    if (event.type === "request_start") {
        bar.set("Starting request");
        return;
    }

    const snapshot = snapshotText(event);
    if (snapshot !== null) {
        if (event.type === "reasoning_snapshot") {
            bar.push(snapshot, "Waiting for response");
        } else if (event.type === "content_snapshot") {
            bar.push(snapshot, "Waiting for request completion");
        } else {
            bar.push(snapshot, "Waiting for response");
        }
        return;
    }

    if (isToolEvent(event)) {
        rememberToolCall(event);
        const tool = updateToolState(event);
        if (tool.error !== null) {
            bar.set(`Normalizer schema error: ${tool.error.message}`);
            return;
        }
        switch (tool.value) {
            case ToolState.dang_gui_yeu_cau:
                bar.beginLiveLine(toolLabel(tool.value));
                break;
            case ToolState.da_gui_yeu_cau:
            case ToolState.da_tiep_nhan:
                bar.updateLiveLine(toolLabel(tool.value));
                break;
            case ToolState.da_xu_ly_va_tra_ket_qua:
                bar.finishLiveLine(fullToolText(event));
                break;
        }
        return;
    }

    if (event.type === "request_finished") {
        bar.set("Request finished");
        return;
    }

    const label = responseLabel(response.value);
    if (label !== null) bar.set(label);
}

async function main(): Promise<void> {
    const bar = new StatusBar();
    bar.start();

    try {
        for (let requestId = 1; ; requestId++) {
            if (iterationLimit !== null && requestId > iterationLimit) break;

            // Alternate success/failure forever so both terminal states are visible.
            const failed = requestId % 2 === 0;
            for (const event of requestEvents(requestId, failed)) {
                applyEvent(bar, event);
                await sleep(delayMs);
            }
        }
    } finally {
        bar.stop("Stopped");
    }
}

await main();
