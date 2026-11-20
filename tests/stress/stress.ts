import { appendFileSync, mkdirSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { type HHError, type PluginHandle, PluginRegistry } from "@hh/plugin";
import { is_hh_error, normalize_error } from "@hh/error-contract";

import { startMockOpenAIEndpoint, type MockEndpointHandle, type StressExpectation } from "./mock_openai_endpoint.ts";
import { parseOptions, type Options } from "./options.ts";
import { runSessionLanes } from "./campaign.ts";

type SessionState = "request" | "streaming" | "finished" | "closed";
type RuntimeHandle = { runtime_id: number | bigint };
type RuntimeCloseResult = { code: number | null; signal: string | null };
type CommandResult = { command_id: number | bigint;
    state: SessionState | "unregistered"; result: unknown };
type RequestStatus = {
    turn_id: number | bigint;
    model_finished: boolean;
    tools_seen: number;
    tools_completed: number;
    next_tool: { tool_index: number | bigint; ready: boolean; tool_call: unknown } | null;
};
type RuntimeEvent = {
    kind?: unknown;
    source?: unknown;
    type?: unknown;
    data?: unknown;
    workspace_path?: unknown;
    filesystem_access?: unknown;
    apply?: unknown;
    registry_mode?: unknown;
};

type StaticSessionConfig = {
    credential_signature: string;
    tool_definitions: unknown[];
    provider: string;
    endpoint: string;
    model_id: string;
    context_limit: number | bigint;
    compact_threshold: number | bigint;
    tool_result_timeout_ms: number;
    session_timeout_ms: number;
    compaction_prompt: string;
    workspace_path: string;
    settings_path: string;
    filesystem_access: "none" | "read_only" | "read_write";
    network_access: "none" | "internet_client";
    workspace_registry_mode: "refresh" | "reconcile";
};

type WrongReason = "no_result" | "hang" | "timeout" | "session_dead" | "unexpected_success" | "invalid_result";

type ActiveCase = {
    callId: string;
    expectation: StressExpectation;
    name: string;
    tool: string;
    sequence: number;
    startedAt: number;
};

type FailureRecord = {
    timestamp: string;
    session: number;
    generation: number;
    sequence: number;
    call_id: string;
    case: string;
    tool: string;
    expectation: StressExpectation;
    outcome: string;
    reason: WrongReason | null;
    duration_ms: number;
    diagnostic: string;
    result: unknown | null;
    error: HHError | null;
};

const stressDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(stressDirectory, "..", "..");
const sessionApiManifest = resolve(repositoryRoot, "plugins", "session-api", "plugin.json");

function objectValue(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

class FailureJsonl {
    readonly path: string;

    constructor(path: string) {
        this.path = path;
        mkdirSync(dirname(path), { recursive: true });
    }

    append(record: FailureRecord): void {
        appendFileSync(
            this.path,
            `${JSON.stringify(record, (_, value) => typeof value === "bigint" ? value.toString() : value)}\n`,
            "utf8",
        );
    }
}

function caseFromToolCall(toolCall: unknown): ActiveCase | null {
    const call = objectValue(toolCall);
    const fn = objectValue(call?.function);
    if (typeof call?.id !== "string" || typeof fn?.name !== "string") return null;
    const match = /^hhstress-([sf])-(\d+)-(.+)$/.exec(call.id);
    if (match === null) return null;
    return {
        callId: call.id,
        expectation: match[1] === "s" ? "success" : "failure",
        name: match[3],
        tool: fn.name,
        sequence: Number(match[2]),
        startedAt: Date.now(),
    };
}

function toolResultOutcome(message: unknown): "success" | "failure" | "invalid" {
    const result = objectValue(message);
    if (result === null || result.role !== "tool" || typeof result.content !== "string") return "invalid";
    try {
        const envelope = objectValue(JSON.parse(result.content));
        if (envelope === null || !Array.isArray(envelope.results) || envelope.results.length === 0) return "invalid";
        const item = objectValue(envelope.results[0]);
        if (item === null) return "invalid";
        if (item.ok === true && item.error === null) return "success";
        if (item.ok === false && item.error !== null && typeof item.error === "object") return "failure";
        return "invalid";
    } catch {
        return "invalid";
    }
}

function toolResultDiagnostic(message: unknown): string {
    const result = objectValue(message);
    if (result === null || typeof result.content !== "string") return "missing role=tool content";
    try {
        const envelope = objectValue(JSON.parse(result.content));
        const item = envelope !== null && Array.isArray(envelope.results)
            ? objectValue(envelope.results[0])
            : null;
        if (item?.error !== null && item?.error !== undefined) {
            const error = objectValue(item.error);
            const messageValue = typeof error?.message === "string" ? error.message : JSON.stringify(item.error);
            const type = typeof error?.type === "string" ? error.type : "tool_error";
            return `${type}: ${messageValue}`;
        }
        return "invalid result envelope";
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

function errorHasType(value: unknown, type: string): boolean {
    const error = objectValue(value);
    if (error === null) return false;
    if (error.type === type) return true;
    return Array.isArray(error.causes) && error.causes.some((cause) => errorHasType(cause, type));
}

function errorDiagnostic(value: unknown): string {
    if (value instanceof Error) return value.message;
    const normalized = normalize_error(value, {
        source: "stress_harness",
        operation: "case_failure",
    });
    return `${normalized.type}: ${normalized.message}`;
}

class HarnessDeadlineError extends Error {
    readonly operation: string;
    readonly timeoutMs: number;

    constructor(operation: string, timeoutMs: number) {
        super(`${operation} exceeded harness deadline ${timeoutMs} ms`);
        this.name = "HarnessDeadlineError";
        this.operation = operation;
        this.timeoutMs = timeoutMs;
    }
}

class RecoveryBlockedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RecoveryBlockedError";
    }
}

type ActivityWaiter = {
    resolve: () => void;
    reject: (error: HHError) => void;
};

class RuntimeActivity {
    #version = 0;
    #failure: HHError | null = null;
    readonly #waiters = new Set<ActivityWaiter>();

    get version(): number { return this.#version; }

    event(event: RuntimeEvent): void {
        if (event.source !== "sessions") return;
        if (event.type !== "tool_ready"
            && event.type !== "request_finished"
            && event.type !== "request_failed") return;
        ++this.#version;
        for (const waiter of this.#waiters) waiter.resolve();
        this.#waiters.clear();
    }

    fail(error: unknown): void {
        this.#failure ??= normalize_error(error, {
            source: "stress_harness",
            operation: "wait_runtime",
        });
        for (const waiter of this.#waiters) waiter.reject(this.#failure);
        this.#waiters.clear();
    }

    close(): void {
        this.fail({
            source: "stress_harness",
            operation: "wait_runtime",
            type: "state_error",
            message: "Runtime event stream closed",
            data: [],
            causes: [],
        });
    }

    wait(version: number): Promise<void> {
        if (this.#failure !== null) return Promise.reject(this.#failure);
        if (version !== this.#version) return Promise.resolve();
        return new Promise<void>((finish, reject) => {
            this.#waiters.add({ resolve: finish, reject });
        });
    }
}

class WorkspaceAccessGate {
    #ready = false;
    #resolveReady!: () => void;
    readonly #readyPromise: Promise<void>;

    constructor() {
        this.#readyPromise = new Promise<void>((resolveReady) => {
            this.#resolveReady = resolveReady;
        });
    }

    get ready(): boolean { return this.#ready; }

    markReady(event: RuntimeEvent, workspace: string): void {
        if (event.kind !== "workspace_access_ready") return;
        if (event.workspace_path !== workspace) {
            throw new Error(`workspace access event path mismatch: expected ${workspace}, got ${String(event.workspace_path)}`);
        }
        if (event.filesystem_access !== "read_write") {
            throw new Error(`workspace access event is not read_write: ${String(event.filesystem_access)}`);
        }
        if (!this.#ready) {
            this.#ready = true;
            this.#resolveReady();
        }
    }

    async followerApply(): Promise<false> {
        if (!this.#ready) await this.#readyPromise;
        return false;
    }
}

async function within<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(new HarnessDeadlineError(operation, timeoutMs)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

class Metrics {
    readonly startedAt: number;
    expectedSuccess = { total: 0, success: 0, failed: 0 };
    expectedFailure = { total: 0, correct: 0, wrong: 0 };
    wrongReasons: Record<WrongReason, number> = {
        no_result: 0,
        hang: 0,
        timeout: 0,
        session_dead: 0,
        unexpected_success: 0,
        invalid_result: 0,
    };
    toolCalls = 0;
    toolResults = 0;
    sessionDeaths = 0;
    recoveries = 0;
    generations = 0;
    currentGeneration = 0;
    lastError = "none";
    status = "starting";
    readonly successFailuresByCase = new Map<string, number>();
    readonly wrongFailuresByCase = new Map<string, number>();
    lastProgressAt = performance.now();

    readonly #pending = new Map<string, ActiveCase>();
    readonly #resolved = new Set<string>();
    readonly #resolvedOrder: string[] = [];
    readonly #waiters = new Map<string, Array<() => void>>();
    readonly #failureLog: FailureJsonl;
    readonly session: number;
    readonly #firstToolResult: Promise<void>;
    #resolveFirstToolResult: (() => void) | null = null;
    onChange: () => void = () => {};
    onToolCall: (line: string) => void = () => {};

    constructor(startedAt: number, failureLog: FailureJsonl, session = 1) {
        this.startedAt = startedAt;
        this.#failureLog = failureLog;
        this.session = session;
        this.#firstToolResult = new Promise<void>((finish) => {
            this.#resolveFirstToolResult = finish;
        });
    }

    get completed(): number {
        return this.expectedSuccess.success + this.expectedSuccess.failed
            + this.expectedFailure.correct + this.expectedFailure.wrong;
    }

    register(toolCall: unknown): ActiveCase | null {
        const testCase = caseFromToolCall(toolCall);
        if (testCase === null || this.#pending.has(testCase.callId) || this.#resolved.has(testCase.callId)) return testCase;
        this.#pending.set(testCase.callId, testCase);
        this.toolCalls += 1;
        if (testCase.expectation === "success") this.expectedSuccess.total += 1;
        else this.expectedFailure.total += 1;
        this.lastProgressAt = performance.now();
        this.onToolCall(`[tools call] ${testCase.tool}`);
        this.onChange();
        return testCase;
    }

    result(callId: string, message: unknown): void {
        if (this.#resolved.has(callId)) return;
        let testCase = this.#pending.get(callId);
        if (testCase === undefined) {
            const synthetic = caseFromToolCall({ id: callId, function: { name: "unknown" } });
            if (synthetic === null) return;
            this.register({ id: callId, function: { name: "unknown" } });
            testCase = this.#pending.get(callId);
            if (testCase === undefined) return;
        }

        this.toolResults += 1;
        if (this.toolResults === 1) {
            this.#resolveFirstToolResult?.();
            this.#resolveFirstToolResult = null;
        }
        const outcome = toolResultOutcome(message);
        if (testCase.expectation === "success") {
            if (outcome === "success") this.expectedSuccess.success += 1;
            else {
                this.expectedSuccess.failed += 1;
                this.successFailuresByCase.set(
                    testCase.name,
                    (this.successFailuresByCase.get(testCase.name) ?? 0) + 1,
                );
                this.lastError = `${testCase.name}: expected success, got ${outcome}; ${toolResultDiagnostic(message)}`;
                this.#logFailure(
                    testCase,
                    outcome,
                    outcome === "invalid" ? "invalid_result" : null,
                    toolResultDiagnostic(message),
                    message,
                    null,
                );
            }
            if (outcome === "invalid") this.wrongReasons.invalid_result += 1;
        } else if (outcome === "failure") {
            this.expectedFailure.correct += 1;
        } else {
            this.expectedFailure.wrong += 1;
            this.wrongFailuresByCase.set(
                testCase.name,
                (this.wrongFailuresByCase.get(testCase.name) ?? 0) + 1,
            );
            this.wrongReasons[outcome === "success" ? "unexpected_success" : "invalid_result"] += 1;
            this.lastError = `${testCase.name}: expected failure, got ${outcome}`;
            this.#logFailure(
                testCase,
                outcome,
                outcome === "success" ? "unexpected_success" : "invalid_result",
                outcome === "invalid" ? toolResultDiagnostic(message) : "tool unexpectedly succeeded",
                message,
                null,
            );
        }
        this.#finish(callId);
    }

    wrong(callId: string, reason: WrongReason, error: unknown = null): void {
        if (this.#resolved.has(callId)) return;
        const testCase = this.#pending.get(callId);
        if (testCase === undefined) return;
        if (testCase.expectation === "success") {
            this.expectedSuccess.failed += 1;
            this.successFailuresByCase.set(
                testCase.name,
                (this.successFailuresByCase.get(testCase.name) ?? 0) + 1,
            );
        } else {
            this.expectedFailure.wrong += 1;
            this.wrongFailuresByCase.set(
                testCase.name,
                (this.wrongFailuresByCase.get(testCase.name) ?? 0) + 1,
            );
            this.wrongReasons[reason] += 1;
        }
        this.#logFailure(
            testCase,
            "no_result",
            reason,
            error === null ? reason : errorDiagnostic(error),
            null,
            error,
        );
        this.#finish(callId);
    }

    wrongPending(reason: WrongReason, error: unknown = null): void {
        for (const callId of [...this.#pending.keys()]) this.wrong(callId, reason, error);
    }

    sessionDied(error: unknown): void {
        this.sessionDeaths += 1;
        this.status = "dead / recovering";
        this.lastError = error instanceof Error
            ? error.message
            : JSON.stringify(error, (_, value) => typeof value === "bigint" ? value.toString() : value);
        this.lastProgressAt = performance.now();
        this.onChange();
    }

    sessionStarted(): void {
        this.generations += 1;
        if (this.generations > 1) this.recoveries += 1;
        this.currentGeneration = this.generations;
        this.status = `generation ${this.currentGeneration} active`;
        this.lastProgressAt = performance.now();
        this.onChange();
    }

    async waitForResult(callId: string, timeoutMs: number): Promise<boolean> {
        if (this.#resolved.has(callId)) return true;
        let timer: NodeJS.Timeout | undefined;
        return new Promise<boolean>((finish) => {
            const done = (): void => {
                if (timer !== undefined) clearTimeout(timer);
                finish(true);
            };
            const list = this.#waiters.get(callId) ?? [];
            list.push(done);
            this.#waiters.set(callId, list);
            timer = setTimeout(() => {
                const current = this.#waiters.get(callId);
                if (current !== undefined) {
                    const index = current.indexOf(done);
                    if (index >= 0) current.splice(index, 1);
                    if (current.length === 0) this.#waiters.delete(callId);
                }
                finish(this.#resolved.has(callId));
            }, timeoutMs);
        });
    }

    waitForFirstToolResult(): Promise<void> {
        return this.#firstToolResult;
    }

    #finish(callId: string): void {
        this.#pending.delete(callId);
        this.#resolved.add(callId);
        this.#resolvedOrder.push(callId);
        while (this.#resolvedOrder.length > 8192) {
            const oldest = this.#resolvedOrder.shift();
            if (oldest !== undefined) this.#resolved.delete(oldest);
        }
        const waiters = this.#waiters.get(callId) ?? [];
        this.#waiters.delete(callId);
        for (const waiter of waiters) waiter();
        this.lastProgressAt = performance.now();
        this.onChange();
    }

    #logFailure(
        testCase: ActiveCase,
        outcome: string,
        reason: WrongReason | null,
        diagnostic: string,
        result: unknown | null,
        error: unknown,
    ): void {
        this.#failureLog.append({
            timestamp: new Date().toISOString(),
            session: this.session,
            generation: this.currentGeneration,
            sequence: testCase.sequence,
            call_id: testCase.callId,
            case: testCase.name,
            tool: testCase.tool,
            expectation: testCase.expectation,
            outcome,
            reason,
            duration_ms: Date.now() - testCase.startedAt,
            diagnostic,
            result,
            error: error === null ? null : normalize_error(error, {
                source: "stress_harness",
                operation: "case_failure",
            }),
        });
    }
}

function percentage(numerator: number, denominator: number): string {
    return denominator === 0 ? "-" : `${((numerator / denominator) * 100).toFixed(3)}%`;
}

function duration(milliseconds: number): string {
    const totalMilliseconds = Math.max(0, Math.floor(milliseconds));
    const totalSeconds = Math.floor(totalMilliseconds / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const millisecondsPart = totalMilliseconds % 1000;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millisecondsPart).padStart(3, "0")}`;
}

type DashboardPort = {
    note(line: string): void;
    render(force?: boolean): void;
};

class Dashboard {
    readonly #logs: string[] = [];
    #active = false;
    #lastRender = 0;
    #timer: NodeJS.Timeout | undefined;
    readonly metrics: Metrics;
    readonly options: Options;
    readonly endpoint: MockEndpointHandle;
    readonly #color: boolean;

    static readonly ansi = {
        reset: "\u001b[0m",
        bold: "\u001b[1m",
        dim: "\u001b[2m",
        red: "\u001b[31m",
        green: "\u001b[32m",
        yellow: "\u001b[33m",
        cyan: "\u001b[36m",
    } as const;

    constructor(metrics: Metrics, options: Options, endpoint: MockEndpointHandle) {
        this.metrics = metrics;
        this.options = options;
        this.endpoint = endpoint;
        this.#color = options.colorMode === "always"
            || (options.colorMode === "auto" && process.stdout.isTTY && process.env.NO_COLOR === undefined);
    }

    start(): void {
        if (this.#active) return;
        this.#active = true;
        if (process.stdout.isTTY) process.stdout.write("\u001b[?1049h\u001b[?25l\u001b[2J\u001b[H");
        this.#timer = setInterval(() => this.render(true), 100);
        this.render(true);
    }

    stop(): void {
        if (!this.#active) return;
        if (this.#timer !== undefined) clearInterval(this.#timer);
        this.render(true);
        if (process.stdout.isTTY) process.stdout.write("\u001b[?25h\u001b[?1049l");
        this.#active = false;
    }

    tool(line: string): void {
        this.#logs.push(line);
        if (this.#logs.length > 500) this.#logs.splice(0, this.#logs.length - 500);
        if (!process.stdout.isTTY) process.stdout.write(`${line}\n`);
        this.render();
    }

    note(line: string): void {
        this.metrics.status = line;
        if (!process.stdout.isTTY) process.stdout.write(`[session] ${line}\n`);
        this.render();
    }

    render(force = false): void {
        if (!this.#active || !process.stdout.isTTY) return;
        const now = performance.now();
        if (!force && now - this.#lastRender < 50) return;
        this.#lastRender = now;
        const columns = Math.max(process.stdout.columns ?? 120, 80);
        const rows = Math.max(process.stdout.rows ?? 30, 16);
        const leftWidth = Math.max(30, Math.floor((columns - 1) * 0.52));
        const rightWidth = columns - leftWidth - 1;
        const bodyRows = rows - 2;
        const left = this.#logs.slice(-bodyRows);
        const right = this.#metricsLines().slice(0, bodyRows);
        let frame = "\u001b[H";
        frame += `${this.#paint("TOOL LOG".padEnd(leftWidth), "bold")}│${this.#paint("MEASUREMENTS".padEnd(rightWidth), "bold")}\n`;
        frame += `${this.#paint("─".repeat(leftWidth), "dim")}┼${this.#paint("─".repeat(rightWidth), "dim")}\n`;
        for (let row = 0; row < bodyRows; row += 1) {
            const l = (left[row] ?? "").slice(0, leftWidth);
            const rightLine = right[row] ?? { text: "", tone: "default" as const };
            const r = rightLine.text.slice(0, rightWidth);
            frame += `\u001b[2K${this.#paint(l.padEnd(leftWidth), l ? "cyan" : "default")}│${this.#paint(r.padEnd(rightWidth), rightLine.tone)}`;
            if (row + 1 < bodyRows) frame += "\n";
        }
        process.stdout.write(frame);
    }

    #paint(text: string, tone: "default" | "bold" | "dim" | "red" | "green" | "yellow" | "cyan"): string {
        if (!this.#color || tone === "default") return text;
        return `${Dashboard.ansi[tone]}${text}${Dashboard.ansi.reset}`;
    }

    #metricsLines(): Array<{ text: string; tone: "default" | "bold" | "dim" | "red" | "green" | "yellow" | "cyan" }> {
        const m = this.metrics;
        const endpointStats = this.endpoint.stats();
        const wrongTotal = Object.values(m.wrongReasons).reduce((total, value) => total + value, 0);
        const statusTone = m.status.includes("fatal") || m.status.includes("died")
            ? "red"
            : m.status.includes("recover")
                ? "yellow"
                : m.status.includes("active")
                    ? "green"
                    : "dim";
        return [
            { text: `TOTAL ELAPSED  ${duration(performance.now() - m.startedAt)}`, tone: "bold" },
            { text: `workspace: ${this.options.workspace}`, tone: "dim" },
            { text: `failures: ${this.options.failureLog}`, tone: "dim" },
            { text: `endpoint: 127.0.0.1:${this.endpoint.port}`, tone: "dim" },
            { text: "", tone: "default" },
            { text: "1. CASE MUST SUCCEED", tone: "bold" },
            { text: `total:    ${m.expectedSuccess.total}`, tone: "default" },
            { text: `success:  ${m.expectedSuccess.success}`, tone: m.expectedSuccess.success > 0 ? "green" : "dim" },
            { text: `failed:   ${m.expectedSuccess.failed}`, tone: m.expectedSuccess.failed > 0 ? "red" : "dim" },
            { text: `by case:  ${this.#caseCounts(m.successFailuresByCase)}`, tone: m.expectedSuccess.failed > 0 ? "red" : "dim" },
            { text: `rate:     ${percentage(m.expectedSuccess.success, m.expectedSuccess.total)}`, tone: m.expectedSuccess.failed > 0 ? "yellow" : "green" },
            { text: "", tone: "default" },
            { text: "2. CASE MUST FAIL", tone: "bold" },
            { text: `total:          ${m.expectedFailure.total}`, tone: "default" },
            { text: `correct fail:   ${m.expectedFailure.correct}`, tone: m.expectedFailure.correct > 0 ? "green" : "dim" },
            { text: `wrong fail:     ${m.expectedFailure.wrong}`, tone: m.expectedFailure.wrong > 0 ? "red" : "dim" },
            { text: `by case:        ${this.#caseCounts(m.wrongFailuresByCase)}`, tone: m.expectedFailure.wrong > 0 ? "red" : "dim" },
            { text: `handled rate:   ${percentage(m.expectedFailure.correct, m.expectedFailure.total)}`, tone: m.expectedFailure.wrong > 0 ? "yellow" : "green" },
            { text: "", tone: "default" },
            { text: "WRONG-FAIL REASONS", tone: wrongTotal > 0 ? "red" : "dim" },
            { text: `no_result ${m.wrongReasons.no_result} | hang ${m.wrongReasons.hang} | timeout ${m.wrongReasons.timeout}`, tone: wrongTotal > 0 ? "red" : "dim" },
            { text: `session_dead ${m.wrongReasons.session_dead} | unexpected_ok ${m.wrongReasons.unexpected_success}`, tone: wrongTotal > 0 ? "red" : "dim" },
            { text: `invalid_result ${m.wrongReasons.invalid_result}`, tone: wrongTotal > 0 ? "red" : "dim" },
            { text: "", tone: "default" },
            { text: "3. SESSION HEALTH", tone: "bold" },
            { text: `deaths:       ${m.sessionDeaths}`, tone: m.sessionDeaths > 0 ? "red" : "dim" },
            { text: `recoveries:   ${m.recoveries}`, tone: m.recoveries > 0 ? "yellow" : "dim" },
            { text: `generation:   ${m.currentGeneration}`, tone: "default" },
            { text: `active:       1 max`, tone: "dim" },
            { text: `status:       ${m.status}`, tone: statusTone },
            { text: "", tone: "default" },
            { text: `calls/results: ${m.toolCalls}/${m.toolResults} | completed ${m.completed}`, tone: "default" },
            { text: `provider turns: ${endpointStats.toolRequests}`, tone: endpointStats.toolRequests > 1 ? "yellow" : "dim" },
            { text: `HTTP/compact:  ${endpointStats.requests}/${endpointStats.summaryRequests}`, tone: "dim" },
            { text: `injected fault: ${endpointStats.injectedFaults}`, tone: endpointStats.injectedFaults > 0 ? "yellow" : "dim" },
            { text: `last error:   ${m.lastError}`, tone: m.lastError === "none" ? "dim" : "red" },
        ];
    }

    #caseCounts(values: Map<string, number>): string {
        if (values.size === 0) return "none";
        return [...values.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 3)
            .map(([name, count]) => `${name}=${count}`)
            .join(", ");
    }
}

class MultiDashboard {
    readonly metrics: Metrics[];
    readonly options: Options;
    readonly endpoint: MockEndpointHandle;
    readonly #color: boolean;
    #active = false;
    #lastRender = 0;
    #timer: NodeJS.Timeout | undefined;
    #scroll = 0;
    #inputHandler: ((chunk: Buffer) => void) | undefined;
    #restoreRawMode = false;
    #requestStop: (() => void) | undefined;

    constructor(metrics: Metrics[], options: Options, endpoint: MockEndpointHandle) {
        this.metrics = metrics;
        this.options = options;
        this.endpoint = endpoint;
        this.#color = options.colorMode === "always"
            || (options.colorMode === "auto" && process.stdout.isTTY && process.env.NO_COLOR === undefined);
    }

    panel(session: number): DashboardPort {
        const metrics = this.metrics[session - 1];
        return {
            note: (line: string): void => {
                metrics.status = line;
                this.render();
            },
            render: (force = false): void => this.render(force),
        };
    }

    start(requestStop: () => void): void {
        if (this.#active) return;
        this.#active = true;
        this.#requestStop = requestStop;
        if (process.stdout.isTTY) {
            process.stdout.write("\u001b[?1049h\u001b[?25l\u001b[2J\u001b[H");
            if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
                this.#restoreRawMode = !process.stdin.isRaw;
                process.stdin.setRawMode(true);
                process.stdin.resume();
                this.#inputHandler = (chunk: Buffer): void => this.#handleInput(chunk.toString("utf8"));
                process.stdin.on("data", this.#inputHandler);
            }
        }
        this.#timer = setInterval(() => this.render(true), 100);
        this.render(true);
    }

    stop(): void {
        if (!this.#active) return;
        if (this.#timer !== undefined) clearInterval(this.#timer);
        if (this.#inputHandler !== undefined) process.stdin.off("data", this.#inputHandler);
        if (this.#restoreRawMode && process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
            process.stdin.setRawMode(false);
        }
        this.render(true);
        if (process.stdout.isTTY) process.stdout.write("\u001b[?25h\u001b[?1049l");
        this.#active = false;
    }

    render(force = false): void {
        if (!this.#active) return;
        if (!process.stdout.isTTY) return;
        const now = performance.now();
        if (!force && now - this.#lastRender < 50) return;
        this.#lastRender = now;

        const columns = Math.max(process.stdout.columns ?? 120, 72);
        const rows = Math.max(process.stdout.rows ?? 30, 12);
        const endpointStats = this.endpoint.stats();
        const completed = this.metrics.reduce((total, metric) => total + metric.completed, 0);
        const deaths = this.metrics.reduce((total, metric) => total + metric.sessionDeaths, 0);
        const header = [
            this.#paint(
                `MULTI SESSION STRESS  sessions=${this.metrics.length}  elapsed=${duration(now - this.metrics[0].startedAt)}  completed=${completed}${this.options.cases > 0 ? `/${this.options.cases}` : ""}`,
                "bold",
            ),
            this.#paint(
                `provider turns=${endpointStats.toolRequests}  deaths=${deaths}  ↑/↓ PgUp/PgDn Home/End scroll  Ctrl+C stop`,
                deaths > 0 ? "yellow" : "dim",
            ),
        ];

        const content = this.metrics.flatMap((metric) => this.#panelLines(metric, columns));
        const viewportRows = Math.max(1, rows - header.length);
        const maxScroll = Math.max(0, content.length - viewportRows);
        this.#scroll = Math.min(this.#scroll, maxScroll);
        const visible = content.slice(this.#scroll, this.#scroll + viewportRows);

        let frame = "\u001b[H";
        for (const line of header) frame += `\u001b[2K${line.slice(0, columns)}\n`;
        for (let row = 0; row < viewportRows; row += 1) {
            const line = visible[row] ?? "";
            frame += `\u001b[2K${line.slice(0, columns)}`;
            if (row + 1 < viewportRows) frame += "\n";
        }
        process.stdout.write(frame);
    }

    #panelLines(metric: Metrics, width: number): string[] {
        const wrongTotal = Object.values(metric.wrongReasons).reduce((total, value) => total + value, 0);
        const tone = metric.status.includes("fatal") || metric.status.includes("died")
            ? "red"
            : metric.status.includes("recover")
                ? "yellow"
                : metric.status.includes("active")
                    ? "green"
                    : "dim";
        const line = (text: string, color: "default" | "bold" | "dim" | "red" | "green" | "yellow" | "cyan" = "default"): string =>
            this.#paint(text.slice(0, width), color);
        return [
            line(`┌─ SESSION ${String(metric.session).padStart(2, "0")} ${"─".repeat(Math.max(0, width - 14))}`, "bold"),
            line(`│ status: ${metric.status}`, tone),
            line(`│ success  total=${metric.expectedSuccess.total} ok=${metric.expectedSuccess.success} failed=${metric.expectedSuccess.failed} rate=${percentage(metric.expectedSuccess.success, metric.expectedSuccess.total)}`, metric.expectedSuccess.failed > 0 ? "red" : "green"),
            line(`│ expected-fail  total=${metric.expectedFailure.total} correct=${metric.expectedFailure.correct} wrong=${metric.expectedFailure.wrong} rate=${percentage(metric.expectedFailure.correct, metric.expectedFailure.total)}`, metric.expectedFailure.wrong > 0 ? "red" : "green"),
            line(`│ wrong: no_result=${metric.wrongReasons.no_result} hang=${metric.wrongReasons.hang} timeout=${metric.wrongReasons.timeout} dead=${metric.wrongReasons.session_dead} unexpected_ok=${metric.wrongReasons.unexpected_success} invalid=${metric.wrongReasons.invalid_result}`, wrongTotal > 0 ? "red" : "dim"),
            line(`│ calls/results/completed: ${metric.toolCalls}/${metric.toolResults}/${metric.completed}`),
            line(`│ generation=${metric.currentGeneration} deaths=${metric.sessionDeaths} recoveries=${metric.recoveries}`),
            line(`│ last error: ${metric.lastError}`, metric.lastError === "none" ? "dim" : "red"),
            line(`└${"─".repeat(Math.max(0, width - 1))}`, "dim"),
        ];
    }

    #handleInput(value: string): void {
        if (value.includes("\u0003")) {
            this.#requestStop?.();
            return;
        }
        const rows = Math.max(process.stdout.rows ?? 30, 12);
        const page = Math.max(1, rows - 4);
        if (value.includes("\u001b[A")) this.#scroll = Math.max(0, this.#scroll - 1);
        else if (value.includes("\u001b[B")) this.#scroll += 1;
        else if (value.includes("\u001b[5~")) this.#scroll = Math.max(0, this.#scroll - page);
        else if (value.includes("\u001b[6~")) this.#scroll += page;
        else if (value.includes("\u001b[H") || value.includes("\u001b[1~")) this.#scroll = 0;
        else if (value.includes("\u001b[F") || value.includes("\u001b[4~")) this.#scroll = Number.MAX_SAFE_INTEGER;
        else return;
        this.render(true);
    }

    #paint(text: string, tone: "default" | "bold" | "dim" | "red" | "green" | "yellow" | "cyan"): string {
        if (!this.#color || tone === "default") return text;
        return `${Dashboard.ansi[tone]}${text}${Dashboard.ansi.reset}`;
    }
}

async function pluginCall<T>(plugin: PluginHandle, name: string, ...args: unknown[]): Promise<T> {
    const invoked = await plugin.call(name, ...args);
    if (invoked.error !== null) throw invoked.error;
    const result = invoked.value as { value: T | null; error: unknown | null };
    if (result.error !== null) throw result.error;
    return result.value as T;
}

async function prepareWorkspace(workspace: string): Promise<void> {
    const directory = resolve(workspace, ".hh_stress");
    await mkdir(directory, { recursive: true });
    await writeFile(resolve(directory, "probe.txt"), [
        "HH_STRESS",
        "This file belongs to the homegrowh_harness stress test.",
        "It is safe for read/glob/grep test cases.",
        "",
    ].join("\r\n"), "utf8");
}

async function prepareCase(testCase: ActiveCase, workspace: string): Promise<void> {
    const directory = resolve(workspace, ".hh_stress");
    if (testCase.name === "edit_probe") {
        await writeFile(
            resolve(directory, `edit-${testCase.sequence}.txt`),
            `HH_STRESS_OLD_${testCase.sequence}\r\n`,
            "utf8",
        );
    } else if (testCase.name === "edit_missing_old_content") {
        await writeFile(
            resolve(directory, `edit-fail-${testCase.sequence}.txt`),
            "HH_STRESS_ACTUAL_CONTENT\r\n",
            "utf8",
        );
    } else if (testCase.name === "write_new") {
        await rm(resolve(directory, `write-${testCase.sequence}.txt`), { force: true });
    }
}

async function cleanupCase(testCase: ActiveCase, workspace: string): Promise<void> {
    const directory = resolve(workspace, ".hh_stress");
    if (testCase.name === "write_new") {
        await rm(resolve(directory, `write-${testCase.sequence}.txt`), { force: true });
    } else if (testCase.name === "edit_probe") {
        await rm(resolve(directory, `edit-${testCase.sequence}.txt`), { force: true });
    } else if (testCase.name === "edit_missing_old_content") {
        await rm(resolve(directory, `edit-fail-${testCase.sequence}.txt`), { force: true });
    }
}

function sessionConfig(
    options: Options,
    endpoint: string,
    staticConfig: StaticSessionConfig,
    workspace = options.workspace,
): Record<string, unknown> {
    return {
        ...staticConfig,
        credential_signature: "hh-stress/local",
        history: [],
        session_current: { messages: [{ role: "user", content: "Run the deterministic local stress tool loop." }] },
        provider: "openai",
        endpoint,
        model_id: "hh-stress-model",
        context_limit: options.contextLimit,
        compact_threshold: options.compactThreshold,
        tool_result_timeout_ms: options.toolTimeoutMs,
        session_timeout_ms: -1,
        workspace_path: workspace,
        settings_path: options.settings,
        filesystem_access: "read_write",
        network_access: "none",
        workspace_registry_mode: options.workspaceRegistryMode,
    };
}

async function eventPump(
    plugin: PluginHandle,
    runtimeId: number | bigint,
    metrics: Metrics,
    activity: RuntimeActivity,
    accessGate: WorkspaceAccessGate,
    workspace: string,
): Promise<void> {
    try {
        for (;;) {
            const raw = await pluginCall<unknown | null>(plugin, "stream_event", runtimeId);
            if (raw === null) {
                activity.close();
                return;
            }
            const event = await pluginCall<RuntimeEvent>(plugin, "parse_event", raw);
            accessGate.markReady(event, workspace);
            activity.event(event);
            const data = objectValue(event.data);
            if (event.source === "sessions" && event.type === "tool_ready") {
                metrics.register(data?.tool_call);
            } else if (event.source === "sessions" && event.type === "tool_result") {
                if (typeof data?.call_id === "string") metrics.result(data.call_id, data.result);
            }
        }
    } catch (error) {
        activity.fail(error);
        throw error;
    }
}

function shouldAbortActiveTurn(metrics: Metrics, options: Options, stopRequested: boolean): boolean {
    if (stopRequested) return true;
    return options.durationHours > 0 && performance.now() - metrics.startedAt >= options.durationHours * 3600_000;
}

function campaignComplete(metrics: Metrics, options: Options, stopRequested: boolean): boolean {
    if (stopRequested) return true;
    if (options.cases > 0 && metrics.completed >= options.cases) return true;
    return options.durationHours > 0 && performance.now() - metrics.startedAt >= options.durationHours * 3600_000;
}

async function closeRuntimeBeforeRecovery(
    plugin: PluginHandle,
    runtimeId: number | bigint,
    timeoutMs: number,
): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            await within(pluginCall<RuntimeCloseResult>(plugin, "close_runtime", runtimeId), timeoutMs, "close_runtime");
            return true;
        } catch {
            if (attempt === 0) await delay(100);
        }
    }
    return false;
}

async function runGeneration(
    plugin: PluginHandle,
    config: Record<string, unknown>,
    metrics: Metrics,
    dashboard: DashboardPort,
    endpoint: MockEndpointHandle,
    options: Options,
    workspace: string,
    accessGate: WorkspaceAccessGate,
    resolveApply: () => Promise<boolean>,
    stop: () => boolean,
): Promise<boolean> {
    let opened: RuntimeHandle;
    try {
        opened = await within(
            pluginCall<RuntimeHandle>(plugin, "open_runtime", options.settings),
            options.startupTimeoutMs,
            "open_runtime",
        );
    } catch (error) {
        if (error instanceof HarnessDeadlineError) {
            throw new RecoveryBlockedError(
                "open_runtime timed out before returning runtime_id; refusing retry because runtime ownership is unknown",
            );
        }
        throw error;
    }
    const runtimeId = opened.runtime_id;
    const activity = new RuntimeActivity();
    const events = eventPump(plugin, runtimeId, metrics, activity, accessGate, workspace);
    void events.catch(() => {});
    let nextCommandId = 1n;
    const command = <T = CommandResult>(name: string, ...args: unknown[]): Promise<T> => {
        const id = nextCommandId++;
        return within(pluginCall<T>(plugin, name, runtimeId, id, ...args), options.operationTimeoutMs, name);
    };

    try {
        const apply = await within(
            resolveApply(),
            options.startupTimeoutMs,
            `session_${metrics.session}_workspace_access`,
        );
        const registered = await command<CommandResult>("register_session", config, apply);
        let state = registered.state as SessionState;
        let turnStarted = false;

        while (!stop()) {
            if (state === "request") {
                if (turnStarted) break;
                await command("declare_request");
                metrics.sessionStarted();
                dashboard.note(`generation ${metrics.currentGeneration} active`);
                state = (await command<CommandResult>("start_request")).state as SessionState;
                turnStarted = true;
                continue;
            }
            if (state === "streaming") {
                const activityVersion = activity.version;
                const status = (await command<CommandResult>("request_status")).result as RequestStatus;
                if (status.next_tool?.ready) {
                    const active = metrics.register(status.next_tool.tool_call);
                    if (active === null) throw new Error("ready tool call does not contain a stress call id");
                    await prepareCase(active, workspace);
                    try {
                        await command("approve_tool", status.turn_id, status.next_tool.tool_index);
                    } catch (error) {
                        metrics.wrong(active.callId, error instanceof HarnessDeadlineError
                            ? "hang"
                            : errorHasType(error, "timeout") ? "timeout" : "session_dead", error);
                        throw error;
                    }
                    if (!await metrics.waitForResult(active.callId, options.resultGraceMs)) {
                        const error = new Error(`tool result event missing for ${active.callId}`);
                        metrics.wrong(active.callId, "no_result", error);
                        throw error;
                    }
                    await cleanupCase(active, workspace);
                    endpoint.acknowledge(active.sequence);
                    continue;
                }
                if (status.model_finished && status.tools_completed === status.tools_seen) {
                    state = (await command<CommandResult>("complete_request", status.turn_id)).state as SessionState;
                    continue;
                }
                await within(
                    activity.wait(activityVersion),
                    options.operationTimeoutMs,
                    "wait_runtime_activity",
                );
                continue;
            }
            if (state === "finished") break;
            throw new Error(`session entered unexpected state: ${state}`);
        }

        let closeFailed = false;
        let closeCause: unknown;
        try {
            await command("close");
        } catch (error) {
            closeFailed = true;
            closeCause = error;
        }
        const closed = await closeRuntimeBeforeRecovery(plugin, runtimeId, options.operationTimeoutMs);
        if (!closed) throw new RecoveryBlockedError("runtime could not be closed; refusing to create a second active session");
        await Promise.race([events.catch(() => {}), delay(1000)]);
        if (closeFailed) throw closeCause;
        return true;
    } catch (error) {
        metrics.wrongPending(error instanceof HarnessDeadlineError
            ? "hang"
            : errorHasType(error, "timeout") ? "timeout" : "session_dead", error);
        metrics.sessionDied(error);
        dashboard.note(`generation ${metrics.currentGeneration || metrics.generations + 1} died`);
        const closed = await closeRuntimeBeforeRecovery(plugin, runtimeId, options.operationTimeoutMs);
        if (!closed) throw new RecoveryBlockedError("runtime could not be closed; refusing to create a second active session");
        await Promise.race([events.catch(() => {}), delay(1000)]);
        return false;
    }
}

function multiCompleted(metrics: Metrics[]): number {
    return metrics.reduce((total, item) => total + item.completed, 0);
}

function multiCampaignComplete(
    metrics: Metrics[],
    options: Options,
    startedAt: number,
    stopRequested: boolean,
): boolean {
    if (stopRequested) return true;
    if (options.cases > 0 && multiCompleted(metrics) >= options.cases) return true;
    return options.durationHours > 0 && performance.now() - startedAt >= options.durationHours * 3600_000;
}

async function runMultiSessionCampaign(
    plugin: PluginHandle,
    options: Options,
    endpoint: MockEndpointHandle,
    staticConfig: StaticSessionConfig,
    failureLog: FailureJsonl,
    startedAt: number,
): Promise<Metrics[]> {
    const metrics = Array.from(
        { length: options.sessions },
        (_, index) => new Metrics(startedAt, failureLog, index + 1),
    );
    const dashboard = new MultiDashboard(metrics, options, endpoint);
    for (const metric of metrics) {
        metric.onChange = () => dashboard.render();
        metric.onToolCall = () => {};
    }

    let stopRequested = false;
    const requestStop = (): void => {
        stopRequested = true;
        for (const metric of metrics) metric.status = "stop requested";
        dashboard.render(true);
    };
    process.once("SIGINT", requestStop);
    process.once("SIGTERM", requestStop);
    dashboard.start(requestStop);
    const accessGate = new WorkspaceAccessGate();

    try {
        const runLane = async (metric: Metrics, laneOptions: Options): Promise<void> => {
            const panel = dashboard.panel(metric.session);
            const config = sessionConfig(
                laneOptions,
                endpoint.endpoint,
                staticConfig,
                options.workspace,
            );
            while (!multiCampaignComplete(metrics, options, startedAt, stopRequested)) {
                let clean = false;
                try {
                    clean = await runGeneration(
                        plugin,
                        config,
                        metric,
                        panel,
                        endpoint,
                        laneOptions,
                        options.workspace,
                        accessGate,
                        () => accessGate.ready
                            ? Promise.resolve(false)
                            : metric.session === 1
                                ? Promise.resolve(true)
                                : accessGate.followerApply(),
                        () => multiCampaignComplete(metrics, options, startedAt, stopRequested),
                    );
                } catch (error) {
                    if (error instanceof RecoveryBlockedError) throw error;
                    metric.sessionDied(error);
                    panel.note("runtime/session startup failed");
                }
                if (clean || multiCampaignComplete(metrics, options, startedAt, stopRequested)) break;
                panel.note(`recovering in ${options.recoveryDelayMs} ms`);
                await delay(options.recoveryDelayMs);
            }
        };

        const waitUntilLive = (metric: Metrics, lane: Promise<void>): Promise<void> => within(
            Promise.race([
                metric.waitForFirstToolResult(),
                lane.then(() => {
                    if (metric.toolResults === 0) {
                        throw new Error(`session ${metric.session} exited before its first tool result`);
                    }
                    return undefined;
                }),
            ]),
            options.startupTimeoutMs,
            `session_${metric.session}_startup`,
        );

        await runSessionLanes(metrics, metric => runLane(metric, options), waitUntilLive,
            () => endpoint.releaseStartupBarrier(), requestStop);
    } finally {
        process.off("SIGINT", requestStop);
        process.off("SIGTERM", requestStop);
        dashboard.stop();
    }
    return metrics;
}

function aggregateMetrics(metrics: Metrics[]): Record<string, unknown> {
    const wrongReasons: Record<WrongReason, number> = {
        no_result: 0,
        hang: 0,
        timeout: 0,
        session_dead: 0,
        unexpected_success: 0,
        invalid_result: 0,
    };
    for (const metric of metrics) {
        for (const reason of Object.keys(wrongReasons) as WrongReason[]) {
            wrongReasons[reason] += metric.wrongReasons[reason];
        }
    }
    return {
        expected_success: {
            total: metrics.reduce((sum, item) => sum + item.expectedSuccess.total, 0),
            success: metrics.reduce((sum, item) => sum + item.expectedSuccess.success, 0),
            failed: metrics.reduce((sum, item) => sum + item.expectedSuccess.failed, 0),
        },
        expected_failure: {
            total: metrics.reduce((sum, item) => sum + item.expectedFailure.total, 0),
            correct: metrics.reduce((sum, item) => sum + item.expectedFailure.correct, 0),
            wrong: metrics.reduce((sum, item) => sum + item.expectedFailure.wrong, 0),
        },
        wrong_reasons: wrongReasons,
        session_health: {
            deaths: metrics.reduce((sum, item) => sum + item.sessionDeaths, 0),
            recoveries: metrics.reduce((sum, item) => sum + item.recoveries, 0),
            generations: metrics.reduce((sum, item) => sum + item.generations, 0),
        },
        totals: {
            tool_calls: metrics.reduce((sum, item) => sum + item.toolCalls, 0),
            tool_results: metrics.reduce((sum, item) => sum + item.toolResults, 0),
            completed: multiCompleted(metrics),
        },
    };
}

async function main(): Promise<void> {
    const harnessStartedAt = performance.now();
    const options = parseOptions(process.argv.slice(2), {
        workspace: "D:\\tools", settings: resolve(repositoryRoot, "configs", "runtime.toml"),
    });
    await prepareWorkspace(options.workspace);
    const endpoint = await startMockOpenAIEndpoint({
        port: options.port,
        tokenDelayMs: options.tokenDelayMs,
        faultEvery: options.faultEvery,
        caseLimit: options.cases,
        waitForAcknowledgement: true,
        startupBarrier: options.sessions > 1,
    });
    const failureLog = new FailureJsonl(options.failureLog);
    try {
        const registry = new PluginRegistry({ normalize_error, is_hh_error });
        const loaded = await registry.load(sessionApiManifest);
        if (loaded.error !== null) throw loaded.error;
        const plugin = loaded.value;
        await pluginCall<true>(plugin, "set_credential", options.settings, "hh-stress/local", "local-stress-key");
        const staticConfig = await pluginCall<StaticSessionConfig>(
            plugin,
            "map_static_config",
            options.workspace,
            options.settings,
        );
        if (staticConfig.filesystem_access !== "read_write") {
            throw {
                source: "stress_harness",
                operation: "map_static_config",
                type: "configuration_error",
                message: "Stress workspace must resolve to read_write access",
                data: [{
                    workspace_path: options.workspace,
                    filesystem_access: staticConfig.filesystem_access,
                }],
                causes: [],
            } satisfies HHError;
        }

        if (options.sessions > 1) {
            let multiMetrics: Metrics[] = [];
            try {
                multiMetrics = await runMultiSessionCampaign(
                    plugin,
                    options,
                    endpoint,
                    staticConfig,
                    failureLog,
                    harnessStartedAt,
                );
            } catch (error) {
                process.exitCode = 1;
                const normalized = normalize_error(error, { source: "stress_harness", operation: "multi_session_main" });
                process.stderr.write(`${JSON.stringify(normalized)}\n`);
            } finally {
                const summary = {
                    mode: "multi_session",
                    sessions: options.sessions,
                    ...aggregateMetrics(multiMetrics),
                    per_session: multiMetrics.map((metric) => ({
                        session: metric.session,
                        expected_success: metric.expectedSuccess,
                        expected_failure: metric.expectedFailure,
                        wrong_reasons: metric.wrongReasons,
                        session_health: {
                            deaths: metric.sessionDeaths,
                            recoveries: metric.recoveries,
                            generations: metric.generations,
                        },
                        totals: {
                            tool_calls: metric.toolCalls,
                            tool_results: metric.toolResults,
                            completed: metric.completed,
                        },
                        last_error: metric.lastError,
                    })),
                    endpoint: endpoint.stats(),
                    runtime_ms: Math.floor(performance.now() - harnessStartedAt),
                };
                process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
            }
            return;
        }

        const metrics = new Metrics(harnessStartedAt, failureLog);
        const dashboard = new Dashboard(metrics, options, endpoint);
        metrics.onChange = () => dashboard.render();
        metrics.onToolCall = (line) => dashboard.tool(line);
        let stopRequested = false;
        const requestStop = (): void => { stopRequested = true; dashboard.note("stop requested"); };
        process.once("SIGINT", requestStop);
        process.once("SIGTERM", requestStop);
        dashboard.start();
        const accessGate = new WorkspaceAccessGate();
        try {
            const config = sessionConfig(options, endpoint.endpoint, staticConfig);
            while (!campaignComplete(metrics, options, stopRequested)) {
                let clean = false;
                try {
                    clean = await runGeneration(
                        plugin,
                        config,
                        metrics,
                        dashboard,
                        endpoint,
                        options,
                        options.workspace,
                        accessGate,
                        () => Promise.resolve(!accessGate.ready),
                        () => shouldAbortActiveTurn(metrics, options, stopRequested),
                    );
                } catch (error) {
                    if (error instanceof RecoveryBlockedError) throw error;
                    metrics.sessionDied(error);
                    dashboard.note("runtime/session startup failed");
                }
                if (clean || campaignComplete(metrics, options, stopRequested)) break;
                dashboard.note(`recovering in ${options.recoveryDelayMs} ms`);
                await delay(options.recoveryDelayMs);
            }
        } catch (error) {
            metrics.lastError = JSON.stringify(normalize_error(error, { source: "stress_harness", operation: "main" }));
            process.exitCode = 1;
            dashboard.note("fatal: harness stopped");
        } finally {
            process.off("SIGINT", requestStop);
            process.off("SIGTERM", requestStop);
            dashboard.stop();
            const summary = {
                mode: "single_session",
                sessions: 1,
                expected_success: metrics.expectedSuccess,
                expected_failure: metrics.expectedFailure,
                wrong_reasons: metrics.wrongReasons,
                session_health: { deaths: metrics.sessionDeaths, recoveries: metrics.recoveries, generations: metrics.generations },
                totals: { tool_calls: metrics.toolCalls, tool_results: metrics.toolResults, completed: metrics.completed },
                endpoint: endpoint.stats(),
                runtime_ms: Math.floor(performance.now() - metrics.startedAt),
                last_error: metrics.lastError,
            };
            process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        }
    } catch (error) {
        process.exitCode = 1;
        process.stderr.write(`${JSON.stringify(normalize_error(error, { source: "stress_harness", operation: "startup" }))}\n`);
    } finally {
        await endpoint.close().catch(() => {});
    }
}

await main().catch((error: unknown) => {
    process.exitCode = 1;
    process.stderr.write(`${JSON.stringify(normalize_error(error, { source: "stress_harness", operation: "startup" }))}\n`);
});
