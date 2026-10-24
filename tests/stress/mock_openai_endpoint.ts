import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

export type StressExpectation = "success" | "failure";

export type StressCase = {
    sequence: number;
    expectation: StressExpectation;
    name: string;
    tool: string;
    arguments: Record<string, unknown>;
    callId: string;
};

export type MockEndpointOptions = {
    host?: string;
    port?: number;
    tokenDelayMs?: number;
    faultEvery?: number;
    caseLimit?: number;
    waitForAcknowledgement?: boolean;
    startupBarrier?: boolean;
};

export type MockEndpointHandle = {
    host: string;
    port: number;
    endpoint: string;
    acknowledge(sequence: number): void;
    releaseStartupBarrier(): void;
    close(): Promise<void>;
    stats(): { requests: number; toolRequests: number; summaryRequests: number; cases: number; injectedFaults: number };
};

const successCases = [
    { name: "read_probe", tool: "read", arguments: { filePath: ".hh_stress/probe.txt", offset: 1, limit: 40 } },
    { name: "glob_probe", tool: "glob", arguments: { pattern: "*.txt", path: ".hh_stress" } },
    { name: "grep_probe", tool: "grep", arguments: { pattern: "HH_STRESS", path: ".hh_stress/probe.txt" } },
    { name: "read_directory", tool: "read", arguments: { filePath: ".hh_stress", offset: 1, limit: 40 } },
    { name: "write_new", tool: "write", arguments: {} },
    { name: "edit_probe", tool: "edit_file", arguments: {} },
] as const;

const failureCases = [
    { name: "read_missing", tool: "read", arguments: { filePath: ".hh_stress/this-file-must-not-exist.txt" } },
    { name: "glob_missing_directory", tool: "glob", arguments: { pattern: "*.txt", path: ".hh_stress/this-directory-must-not-exist" } },
    { name: "grep_invalid_regex", tool: "grep", arguments: { pattern: "[", path: ".hh_stress/probe.txt" } },
    { name: "read_invalid_arguments", tool: "read", arguments: {} },
    { name: "unknown_tool", tool: "hh_stress_unknown_tool", arguments: {} },
    { name: "write_directory", tool: "write", arguments: { filePath: ".hh_stress", content: "must fail" } },
    { name: "edit_missing_old_content", tool: "edit_file", arguments: {} },
] as const;

export function stressCaseForSequence(sequence: number): StressCase {
    const success = sequence % 2 === 1;
    const source = success ? successCases : failureCases;
    const selected = source[Math.floor((sequence - 1) / 2) % source.length];
    const expectation: StressExpectation = success ? "success" : "failure";
    let argumentsValue: Record<string, unknown> = { ...selected.arguments };
    if (selected.name === "write_new") {
        argumentsValue = {
            filePath: `.hh_stress/write-${sequence}.txt`,
            content: `HH_STRESS_WRITE_${sequence}\n`,
        };
    } else if (selected.name === "edit_probe") {
        argumentsValue = {
            path: `.hh_stress/edit-${sequence}.txt`,
            old_content: `HH_STRESS_OLD_${sequence}\r\n`,
            new_content: `HH_STRESS_NEW_${sequence}\r\n`,
        };
    } else if (selected.name === "edit_missing_old_content") {
        argumentsValue = {
            path: `.hh_stress/edit-fail-${sequence}.txt`,
            old_content: "HH_STRESS_TEXT_THAT_IS_NOT_PRESENT",
            new_content: "replacement",
        };
    }
    return {
        sequence,
        expectation,
        name: selected.name,
        tool: selected.tool,
        arguments: argumentsValue,
        callId: `hhstress-${success ? "s" : "f"}-${String(sequence).padStart(10, "0")}-${selected.name}`,
    };
}

export function sequenceFromStressCallId(callId: string): number | null {
    const match = callId.match(/^hhstress-[sf]-(\d+)-/);
    if (match === null) return null;
    const sequence = Number(match[1]);
    return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

function jsonChunk(id: string, model: string, delta: Record<string, unknown>, finishReason: string | null = null): string {
    return JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
}

function writeSse(response: ServerResponse, value: string): void {
    response.write(`data: ${value}\n\n`);
}

async function maybeDelay(milliseconds: number): Promise<void> {
    if (milliseconds > 0) await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function estimateUsage(body: Record<string, unknown>, completionTokens: number): Record<string, number> {
    const messages = JSON.stringify(body.messages ?? []);
    const tools = JSON.stringify(body.tools ?? []);
    const promptTokens = Math.max(1, Math.ceil((messages.length + tools.length) / 4));
    return {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
    };
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
}

function sendJsonError(response: ServerResponse, status: number, message: string): void {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: { message, type: "invalid_request_error", code: "mock_endpoint_error" } }));
}

export async function startMockOpenAIEndpoint(options: MockEndpointOptions = {}): Promise<MockEndpointHandle> {
    const host = options.host ?? "127.0.0.1";
    const requestedPort = options.port ?? 18080;
    const tokenDelayMs = options.tokenDelayMs ?? 0;
    const faultEvery = options.faultEvery ?? 0;
    const caseLimit = options.caseLimit ?? 0;
    const waitForAcknowledgement = options.waitForAcknowledgement ?? false;
    const startupBarrier = options.startupBarrier ?? false;
    let requests = 0;
    let toolRequests = 0;
    let summaryRequests = 0;
    let cases = 0;
    let injectedFaults = 0;
    const acknowledgements = new Set<number>();
    const acknowledgementWaiters = new Map<number, () => void>();
    let startupReleased = !startupBarrier;
    const startupWaiters = new Set<() => void>();

    const releaseStartupBarrier = (): void => {
        if (startupReleased) return;
        startupReleased = true;
        for (const waiter of startupWaiters) waiter();
        startupWaiters.clear();
    };

    const waitForStartupRelease = (response: ServerResponse): Promise<void> => {
        if (startupReleased) return Promise.resolve();
        return new Promise<void>((resolve) => {
            const finish = (): void => {
                startupWaiters.delete(finish);
                response.off("close", finish);
                resolve();
            };
            startupWaiters.add(finish);
            response.once("close", finish);
        });
    };

    const acknowledge = (sequence: number): void => {
        const waiter = acknowledgementWaiters.get(sequence);
        if (waiter !== undefined) {
            acknowledgementWaiters.delete(sequence);
            waiter();
            return;
        }
        acknowledgements.add(sequence);
    };

    const waitForCase = (sequence: number, response: ServerResponse): Promise<void> => {
        if (!waitForAcknowledgement) return Promise.resolve();
        if (acknowledgements.delete(sequence)) return Promise.resolve();
        return new Promise<void>((resolve) => {
            const finish = (): void => {
                acknowledgementWaiters.delete(sequence);
                response.off("close", finish);
                resolve();
            };
            acknowledgementWaiters.set(sequence, finish);
            response.once("close", finish);
        });
    };

    const server: Server = createServer(async (request, response) => {
        try {
            if (request.method === "GET" && request.url === "/health") {
                response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
                response.end(JSON.stringify({ ok: true, requests, cases }));
                return;
            }
            if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
                sendJsonError(response, 404, "route not found");
                return;
            }

            const body = await readJson(request);
            requests += 1;
            const model = typeof body.model === "string" ? body.model : "hh-stress-model";
            if (body.stream !== true) {
                sendJsonError(response, 400, "stress endpoint requires stream=true");
                return;
            }

            response.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            });
            response.flushHeaders?.();

            const streamId = `chatcmpl-hhstress-${requests}`;
            writeSse(response, jsonChunk(streamId, model, { role: "assistant" }));
            await maybeDelay(tokenDelayMs);

            const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
            if (!hasTools) {
                summaryRequests += 1;
                for (const token of ["Stress", " compaction", " summary", "."]) {
                    writeSse(response, jsonChunk(streamId, model, { content: token }));
                    await maybeDelay(tokenDelayMs);
                }
                writeSse(response, jsonChunk(streamId, model, {}, "stop"));
                writeSse(response, JSON.stringify({
                    id: streamId,
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [],
                    usage: estimateUsage(body, 4),
                }));
                writeSse(response, "[DONE]");
                response.end();
                return;
            }

            toolRequests += 1;
            for (const token of ["stress", " ", "case", " "]) {
                writeSse(response, jsonChunk(streamId, model, { content: token }));
                await maybeDelay(tokenDelayMs);
            }

            let toolIndex = 0;
            const hasMoreCases = () => caseLimit === 0 || cases < caseLimit;
            while (!response.destroyed && hasMoreCases()) {
                const testCase = stressCaseForSequence(++cases);
                const nameSplit = Math.max(1, Math.floor(testCase.tool.length / 2));
                writeSse(response, jsonChunk(streamId, model, {
                    tool_calls: [{
                        index: toolIndex,
                        id: testCase.callId,
                        type: "function",
                        function: { name: testCase.tool.slice(0, nameSplit), arguments: "" },
                    }],
                }));
                await maybeDelay(tokenDelayMs);
                writeSse(response, jsonChunk(streamId, model, {
                    tool_calls: [{
                        index: toolIndex,
                        function: { name: testCase.tool.slice(nameSplit), arguments: "" },
                    }],
                }));
                await maybeDelay(tokenDelayMs);

                const argumentText = JSON.stringify(testCase.arguments);
                const fragmentSize = Math.max(1, Math.ceil(argumentText.length / 3));
                for (let offset = 0; offset < argumentText.length; offset += fragmentSize) {
                    writeSse(response, jsonChunk(streamId, model, {
                        tool_calls: [{
                            index: toolIndex,
                            function: { arguments: argumentText.slice(offset, offset + fragmentSize) },
                        }],
                    }));
                    await maybeDelay(tokenDelayMs);
                }

                if (faultEvery > 0 && testCase.sequence % faultEvery === 0) {
                    injectedFaults += 1;
                    writeSse(response, JSON.stringify({
                        error: {
                            source: "mock_openai_endpoint",
                            operation: "inject_fault",
                            type: "injected_failure",
                            message: "Injected provider failure for stress recovery validation",
                            data: [{ case_sequence: testCase.sequence, call_id: testCase.callId }],
                            causes: [],
                        },
                    }));
                    response.end();
                    return;
                }

                await waitForCase(testCase.sequence, response);
                if (response.destroyed) return;
                if (startupBarrier && toolIndex === 0) {
                    await waitForStartupRelease(response);
                    if (response.destroyed) return;
                }
                ++toolIndex;
                // Even with zero configured token delay, yield between calls so
                // the consumer can approve ready tools while this same model
                // stream remains open.
                if (tokenDelayMs === 0) {
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
                }
            }

            if (response.destroyed) return;
            writeSse(response, jsonChunk(streamId, model, {}, "tool_calls"));
            writeSse(response, JSON.stringify({
                id: streamId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [],
                usage: estimateUsage(body, Math.max(12, toolIndex * 12)),
            }));
            writeSse(response, "[DONE]");
            response.end();
        } catch (error) {
            if (!response.headersSent) {
                sendJsonError(response, 500, error instanceof Error ? error.message : String(error));
            } else {
                response.end();
            }
        }
    });

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => { server.off("listening", onListening); reject(error); };
        const onListening = (): void => { server.off("error", onError); resolve(); };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(requestedPort, host);
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw new Error("mock endpoint did not expose a TCP address");
    }
    const port = address.port;
    return {
        host,
        port,
        endpoint: `http://${host}:${port}/v1/chat/completions`,
        acknowledge,
        releaseStartupBarrier,
        close: () => {
            releaseStartupBarrier();
            for (const finish of acknowledgementWaiters.values()) finish();
            acknowledgementWaiters.clear();
            return new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
        },
        stats: () => ({ requests, toolRequests, summaryRequests, cases, injectedFaults }),
    };
}

function numberArgument(name: string, fallback: number): number {
    const prefix = `--${name}=`;
    const raw = process.argv.slice(2).find((value) => value.startsWith(prefix));
    if (raw === undefined) return fallback;
    const value = Number(raw.slice(prefix.length));
    if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a non-negative number`);
    return value;
}

async function standalone(): Promise<void> {
    const handle = await startMockOpenAIEndpoint({
        port: numberArgument("port", 18080),
        tokenDelayMs: numberArgument("token-delay-ms", 0),
        faultEvery: numberArgument("fault-every", 0),
        caseLimit: numberArgument("cases", 0),
        waitForAcknowledgement: false,
    });
    process.stdout.write(`OpenAI-compatible stress endpoint: ${handle.endpoint}\n`);
    const stop = async (): Promise<void> => { await handle.close(); process.exit(0); };
    process.once("SIGINT", () => { void stop(); });
    process.once("SIGTERM", () => { void stop(); });
}

const entry = process.argv[1] === undefined ? null : pathToFileURL(process.argv[1]).href;
if (entry === import.meta.url) await standalone();
