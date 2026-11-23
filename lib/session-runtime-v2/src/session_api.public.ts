import { cancelSession as prepareCancelSession, pauseSession as preparePauseSession, resumeSession as prepareResumeSession, closeSession as prepareCloseSession, declareRequest as prepareDeclareRequest, registerSession as prepareRegisterSession, startRequest as prepareStartRequest, retryRequest as prepareRetryRequest, requestStatus as prepareRequestStatus, approveTool as prepareApproveTool, approveTools as prepareApproveTools, externalToolResult as prepareExternalToolResult, completeRequest as prepareCompleteRequest, enqueueUserMessage as prepareEnqueueUserMessage, isUInt64 } from "./commands.js";
import type { SessionCommand, SessionConfig } from "./commands.contract.js";
import type { UInt64 } from "./uint64.contract.js";
import { setCredential } from "./credential.js";
import { failure, makeError, normalizeError, success } from "./error.shared_leaf.js";
import type { Result } from "./error.contract.js";
import { parseEvent } from "./events.js";
import { sessionCurrentFromText } from "./session_current.js";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";
import { projectThinkingCurrent, projectThinkingHistory } from "./history_policy.js";
import { isImageTool, projectImageHistory } from "./image_history.js";
import { modelMultimodal } from "./model_multimodal.js";
import type { ModelModality } from "./model_multimodal.contract.js";
import type { StaticSessionConfig, ModelSummary } from "./static_config.contract.js";
import type { BuildSessionConfigInput, MapStaticConfigInput } from "./static_config.contract.js";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { HubServer, type HubConnection } from "./runtime/hub-transport.js";
import { uint64 } from "./commands.js";
import { eventError } from "./events.js";
import type { RuntimeEvent } from "./events.contract.js";
import { combineFailures } from "./error.shared_leaf.js";
import type { HHError } from "./error.contract.js";
import type { CommandResult } from "./runtime/host.events.contract.js";
import { RuntimeProcess } from "./runtime/process.js";
import type { RuntimeCloseResult } from "./runtime/process.contract.js";
import type { RuntimeExecutable } from "./settings.contract.js";
import { runtimeExecutableRequirement } from "./settings.js";

export type RuntimeEntry = {
    connection: HubConnection;
    process: RuntimeProcess;
    close_server: () => Promise<Result<void>>;
    raw_events: unknown[];
    stream_waiters: Array<(result: Result<unknown>) => void>;
    error_events: HHError[];
    error_waiters: Array<(result: Result<HHError | null>) => void>;
    command_waiters: Map<bigint, (result: Result<CommandResult>) => void>;
    reader: Promise<Result<void>>;
    reader_error: HHError | null;
    failures: HHError[];
    reader_closed: boolean;
    abort_requested: boolean;
    fatal_error: HHError | null;
    fatal_errors: HHError[];
    closing: boolean;
    close_task?: Promise<Result<RuntimeCloseResult>>;
    stop_process_observer: () => void;
};

export function failCommands(entry: RuntimeEntry, error: HHError): void {
    for (const waiter of entry.command_waiters.values()) waiter(failure(error));
    entry.command_waiters.clear();
}

export function recordFailure(entry: RuntimeEntry, error: HHError): HHError {
    if (!entry.failures.includes(error)) entry.failures.push(error);
    entry.reader_error = combineFailures("read_events", "Runtime processing encountered multiple failures", entry.failures)!;
    failCommands(entry, entry.reader_error);
    for (const waiter of entry.stream_waiters.splice(0)) waiter(failure(entry.reader_error));
    for (const waiter of entry.error_waiters.splice(0)) waiter(failure(entry.reader_error));
    return entry.reader_error;
}

function finishStreams(entry: RuntimeEntry): void {
    entry.reader_closed = true;
    for (const waiter of entry.stream_waiters.splice(0)) waiter(success(null));
    for (const waiter of entry.error_waiters.splice(0)) waiter(success(null));
}

function pushEvent(entry: RuntimeEntry, raw: unknown): void {
    const waiter = entry.stream_waiters.shift();
    if (waiter !== undefined) waiter(success(raw));
    else entry.raw_events.push(raw);
}

function pushError(entry: RuntimeEntry, error: HHError): void {
    const waiter = entry.error_waiters.shift();
    if (waiter !== undefined) waiter(success(error));
    else entry.error_events.push(error);
}

export function nextEvent(entry: RuntimeEntry): Promise<Result<unknown>> {
    if (entry.raw_events.length > 0) return Promise.resolve(success(entry.raw_events.shift()));
    if (entry.reader_error !== null) return Promise.resolve(failure(entry.reader_error));
    if (entry.reader_closed) return Promise.resolve(success(null));
    return new Promise((settle) => { entry.stream_waiters.push(settle); });
}

export function nextError(entry: RuntimeEntry): Promise<Result<HHError | null>> {
    if (entry.error_events.length > 0) return Promise.resolve(success(entry.error_events.shift()!));
    if (entry.reader_error !== null) return Promise.resolve(failure(entry.reader_error));
    if (entry.reader_closed) return Promise.resolve(success(null));
    return new Promise((settle) => { entry.error_waiters.push(settle); });
}

function dispatchCommand(entry: RuntimeEntry, event: RuntimeEvent): void {
    const error = eventError(event);
    if (event.kind === "runtime_failed" || event.kind === "protocol_error") {
        // The parser guarantees HHError on failure events.
        if (error !== null) {
            if (!entry.fatal_errors.includes(error)) entry.fatal_errors.push(error);
            entry.fatal_error = combineFailures("dispatch_command", "Runtime reported multiple fatal failures", entry.fatal_errors);
            failCommands(entry, entry.fatal_error!);
        }
        return;
    }
    if (event.kind !== "command_finished" && event.kind !== "command_failed") return;
    const id = uint64(event.command_id!, "dispatch_command", "command_id", true);
    if (id.error !== null) {
        recordFailure(entry, id.error);
        return;
    }
    const waiter = entry.command_waiters.get(id.value);
    if (waiter === undefined) return;
    entry.command_waiters.delete(id.value);
    if (event.kind === "command_failed") {
        waiter(failure(error!));
    } else {
        waiter(success({ command_id: event.command_id!, state: event.state!, result: event.result }));
    }
}

function abortReader(entry: RuntimeEntry): void {
    entry.abort_requested = true;
    const cleanup = entry.connection.destroyTransport();
    if (cleanup.error !== null) recordFailure(entry, cleanup.error);
}

export function processFailure(entry: RuntimeEntry, error: HHError): void {
    recordFailure(entry, error);
    abortReader(entry);
}

export async function readEvents(entry: RuntimeEntry): Promise<Result<void>> {
    try {
        for (;;) {
            const received = await entry.connection.receive();
            if (received.error !== null) {
                if (entry.abort_requested && entry.reader_error !== null) return failure(entry.reader_error);
                const error = recordFailure(entry, received.error);
                abortReader(entry);
                return failure(entry.reader_error ?? error);
            }
            if (received.value === null) {
                entry.reader_closed = true;
                if (entry.reader_error !== null) return failure(entry.reader_error);
                if (entry.command_waiters.size !== 0) {
                    return failure(recordFailure(entry, makeError("read_events", "state_error",
                        "Runtime closed with pending commands",
                        [{ command_ids: [...entry.command_waiters.keys()].map((id) => id.toString()) }])));
                }
                finishStreams(entry);
                return success(undefined);
            }
            const parsed = parseEvent(received.value);
            if (parsed.error !== null) {
                recordFailure(entry, parsed.error);
                abortReader(entry);
                return failure(entry.reader_error!);
            }
            pushEvent(entry, received.value);
            const error = eventError(parsed.value);
            if (error !== null) pushError(entry, error);
            dispatchCommand(entry, parsed.value);
        }
    } catch (value) {
        recordFailure(entry, normalizeError(value, "read_events", "system_error"));
        abortReader(entry);
        return failure(entry.reader_error!);
    }
}

export const sessionRuntimeProtocolVersion = 5;
const startupDeadlineMs = 60_000;
const registrationDeadlineMs = 60_000;
const cleanupDeadlineMs = 15_000;

async function awaitBoundary<T>(
    task: Promise<Result<T>>, operation: string, phase: string,
    timeoutMs: number, data: unknown[] = [],
): Promise<Result<T>> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            task,
            new Promise<Result<T>>((settle) => {
                timeout = setTimeout(() => settle(failure(makeError(operation, "timeout",
                    `Session runtime did not complete ${phase}`,
                    [{ phase, timeout_ms: timeoutMs }, ...data]))), timeoutMs);
            }),
        ]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}

export type RuntimeDependencies = {
    listen: (name: string, executable: string, args: readonly string[]) => Promise<Result<HubServer>>;
    spawn: (executable: string, pipeName: string, argumentsBeforePipe?: readonly string[]) => Result<ChildProcess>;
};

const defaultDependencies: RuntimeDependencies = {
    listen: (name, path, args) => HubServer.open(name, path, args),
    spawn(executable, pipeName, argumentsBeforePipe = []) {
        const args = [...argumentsBeforePipe, pipeName];
        try {
            return success(spawn(executable, args, {
                stdio: ["ignore", "ignore", "pipe"],
                windowsHide: true,
            }));
        } catch (error) {
            return failure(normalizeError(error, "open_runtime", "system_error",
                [{ api: "child_process.spawn", path: executable, args }]));
        }
    },
};

async function closeServer(server: HubServer): Promise<Result<void>> {
    try {
        return await server.close();
    } catch (error) {
        return failure(normalizeError(error, "close_runtime", "system_error", [{ api: "IpcServer.close" }]));
    }
}

async function waitForGracefulExit(processMonitor: RuntimeProcess, operation: string): Promise<Result<RuntimeCloseResult>> {
    if (!processMonitor.running) return processMonitor.waitForExit();
    return Promise.race([
        processMonitor.waitForExit(),
        new Promise<Result<RuntimeCloseResult>>((settle) => {
            setTimeout(() => settle(failure(makeError(
                operation,
                "cleanup_incomplete",
                "Runtime process did not exit after graceful shutdown",
                [{ pid: processMonitor.child.pid ?? null }],
            ))), 500);
        }),
    ]);
}

export class RuntimeHost {
    readonly #dependencies: RuntimeDependencies;
    readonly #runtimes = new Map<bigint, RuntimeEntry>();
    #nextRuntimeId = 1n;

    constructor(dependencies: RuntimeDependencies = defaultDependencies) {
        this.#dependencies = dependencies;
    }

    async openRuntime(executable: string | RuntimeExecutable): Promise<Result<{ runtime_id: bigint }>> {
        const path = typeof executable === "string" ? executable : executable?.path;
        const args = typeof executable === "string" ? [] : executable?.arguments;
        if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
            return failure(makeError("open_runtime", "validation_error", "Runtime executable path is invalid", [{ path }]));
        }
        if (!Array.isArray(args) || args.some(value =>
            typeof value !== "string" || value.includes("\0"))) {
            return failure(makeError("open_runtime", "validation_error",
                "Runtime executable arguments must be an array of strings without NUL",
                [{ path, arguments: args }]));
        }
        const id = this.#nextRuntimeId++;
        let server: HubServer | undefined;
        let processMonitor: RuntimeProcess | undefined;
        let connection: HubConnection | undefined;
        try {
            const name = `hh-session-runtime-${randomUUID()}`;
            const pipeName = process.platform === "win32"
                ? `\\\\.\\pipe\\${name}` : `/tmp/${name}.sock`;
            const listening = await this.#dependencies.listen(pipeName, path, args);
            if (listening.error !== null) return failure(listening.error);
            server = listening.value;
            const spawned = this.#dependencies.spawn(path, pipeName, args);
            if (spawned.error !== null) return this.#cleanupOpen(spawned.error, server);
            processMonitor = new RuntimeProcess(spawned.value);
            const deadline = Date.now() + startupDeadlineMs;
            let readyEvent: unknown;
            for (;;) {
                const accepted = await awaitBoundary(
                    Promise.race([server.accept(), processMonitor.beforeConnect]),
                    "open_runtime", "hub_accept", Math.max(0, deadline - Date.now()),
                    [{ pid: processMonitor.child.pid ?? null }]);
                if (accepted.error !== null) return this.#cleanupOpen(accepted.error, server, processMonitor);
                connection = accepted.value;
                const received = await awaitBoundary(
                    Promise.race([connection.receive(), processMonitor.beforeConnect]),
                    "open_runtime", "ready_handshake", Math.max(0, deadline - Date.now()),
                    [{ pid: processMonitor.child.pid ?? null }]);
                if (received.error !== null) {
                    return this.#cleanupOpen(received.error, server, processMonitor, connection);
                }
                if (received.value === null) {
                    return this.#cleanupOpen(makeError("open_runtime", "protocol_error",
                        "Session runtime closed before the ready handshake",
                        [{ expected_protocol_version: sessionRuntimeProtocolVersion }]), server, processMonitor, connection);
                }
                const ready = parseEvent(received.value);
                if (ready.error !== null) return this.#cleanupOpen(ready.error, server, processMonitor, connection);
                const startupError = eventError(ready.value);
                if (startupError !== null) return this.#cleanupOpen(startupError, server, processMonitor, connection);
                if (ready.value.kind !== "ready" || ready.value.protocol_version !== sessionRuntimeProtocolVersion) {
                    return this.#cleanupOpen(makeError("open_runtime", "protocol_error",
                        `Session runtime ready handshake requires protocol version ${sessionRuntimeProtocolVersion}`,
                        [{ expected_protocol_version: sessionRuntimeProtocolVersion,
                            protocol_version: ready.value.protocol_version ?? null,
                            executable: path, arguments: args, raw: received.value }]),
                    server, processMonitor, connection);
                }
                // A transient launch or another peer can connect before the child
                // returned by spawn. Its ready event does not identify our runtime.
                // Older runtimes omit this additive handshake metadata.
                const readyData = ready.value.data;
                const peerPid = typeof readyData === "object" && readyData !== null
                    && "process_id" in readyData ? readyData.process_id : undefined;
                if (peerPid !== undefined) {
                    if (typeof peerPid !== "number" || !Number.isSafeInteger(peerPid) || peerPid <= 0) {
                        return this.#cleanupOpen(makeError("open_runtime", "protocol_error",
                            "Runtime ready process_id must be a positive integer",
                            [{ process_id: peerPid, pid: processMonitor.child.pid ?? null }]),
                        server, processMonitor, connection);
                    }
                    if (peerPid !== processMonitor.child.pid) {
                        const discarded = connection.destroyTransport();
                        if (discarded.error !== null) {
                            return this.#cleanupOpen(discarded.error, server, processMonitor, connection);
                        }
                        connection = undefined;
                        continue;
                    }
                }
                readyEvent = received.value;
                break;
            }
            if (processMonitor.error !== null) {
                return this.#cleanupOpen(processMonitor.error, server, processMonitor, connection);
            }
            processMonitor.connected();
            const entry: RuntimeEntry = {
                connection, process: processMonitor, close_server: () => closeServer(server!),
                raw_events: [readyEvent], stream_waiters: [], error_events: [], error_waiters: [],
                command_waiters: new Map(), reader: Promise.resolve(success(undefined)),
                reader_error: null, failures: [], reader_closed: false, abort_requested: false,
                fatal_error: null, fatal_errors: [], closing: false, stop_process_observer: () => {},
            };
            entry.stop_process_observer = processMonitor.onFailure((error) => processFailure(entry, error));
            this.#runtimes.set(id, entry);
            entry.reader = readEvents(entry);
            return success({ runtime_id: id });
        } catch (error) {
            return this.#cleanupOpen(normalizeError(error, "open_runtime", "system_error"), server, processMonitor, connection);
        }
    }

    async sendRuntime(id: UInt64, message: unknown): Promise<Result<null>> {
        const found = this.#runtime(id, "send");
        if (found.error !== null) return failure(found.error);
        const usable = this.#usable(found.value, "send");
        if (usable !== null) return failure(usable);
        try {
            const sent = await found.value.connection.send(message);
            return sent.error === null ? success(null) : failure(sent.error);
        } catch (error) {
            return failure(normalizeError(error, "send", "system_error"));
        }
    }

    async receiveRuntime(id: UInt64): Promise<Result<RuntimeEvent | null>> {
        const received = await this.streamRuntimeEvent(id);
        if (received.error !== null) return failure(received.error);
        return received.value === null ? success(null) : parseEvent(received.value);
    }

    async streamRuntimeEvent(id: UInt64): Promise<Result<unknown>> {
        const found = this.#runtime(id, "stream_event");
        return found.error === null ? nextEvent(found.value) : failure(found.error);
    }

    async streamRuntimeError(id: UInt64): Promise<Result<HHError | null>> {
        const found = this.#runtime(id, "stream_error");
        return found.error === null ? nextError(found.value) : failure(found.error);
    }

    async executeRuntimeCommand(runtimeId: UInt64, commandId: UInt64, message: unknown): Promise<Result<CommandResult>> {
        const found = this.#runtime(runtimeId, "execute_command");
        if (found.error !== null) return failure(found.error);
        const entry = found.value;
        const usable = this.#usable(entry, "execute_command");
        if (usable !== null) return failure(usable);
        const id = uint64(commandId, "execute_command", "command_id", true);
        if (id.error !== null) return failure(id.error);
        if (entry.command_waiters.has(id.value)) {
            return failure(makeError("execute_command", "state_error", "Command id is already pending",
                [{ command_id: id.value.toString() }]));
        }
        const completed = new Promise<Result<CommandResult>>((settle) => {
            entry.command_waiters.set(id.value, settle);
        });
        const registering = Array.isArray(message) && (message[1] === 1 || message[1] === 1n);
        const dispatch = async (): Promise<Result<CommandResult>> => {
            const sent = await this.sendRuntime(runtimeId, message);
            if (sent.error !== null) {
                entry.command_waiters.delete(id.value);
                return failure(sent.error);
            }
            return completed;
        };
        // Only registration/handshake uses a fixed deadline. Request/tool
        // commands may legitimately run for the caller's configured duration.
        const result = registering
            ? await awaitBoundary(dispatch(), "register_session", "command_ack",
                registrationDeadlineMs, [{ command_id: id.value.toString(),
                    pid: entry.process.child.pid ?? null }])
            : await dispatch();
        if (registering && result.error?.operation === "register_session"
            && result.error.type === "timeout"
            && result.error.data.some(item => typeof item === "object" && item !== null
                && !Array.isArray(item) && (item as { phase?: unknown }).phase === "command_ack")) {
            entry.command_waiters.delete(id.value);
            recordFailure(entry, result.error);
            // This runtime cannot be reused after an indeterminate register.
            // Disconnect the Hub client so native runtime can exit and release its
            // resources without allowing a late ACK into a subsequent Send.
            const closed = entry.connection.destroyTransport();
            if (closed.error !== null) recordFailure(entry, closed.error);
        }
        // The Message Hub server owns the registered addresses and must stay
        // alive until explicit close_runtime, not just first registration.
        return result;
    }

    async closeRuntime(runtimeId: UInt64): Promise<Result<RuntimeCloseResult>> {
        const id = uint64(runtimeId, "close_runtime", "runtime_id", true);
        if (id.error !== null) return failure(id.error);
        const found = this.#runtime(id.value, "close_runtime");
        if (found.error !== null) return failure(found.error);
        const entry = found.value;
        if (entry.close_task !== undefined) return entry.close_task;
        entry.closing = true;
        failCommands(entry, entry.reader_error ?? entry.fatal_error ?? makeError("close_runtime", "state_error",
            "Runtime is closing", [{ runtime_id: id.value.toString() }]));
        entry.close_task = this.#close(id.value, entry);
        const result = await entry.close_task;
        if (this.#runtimes.get(id.value) === entry) entry.close_task = undefined;
        return result;
    }

    // Used by the persistent lease owner before granting another Send. A
    // released lease is not proof that its native process is still healthy.
    checkRuntimeHealth(runtimeId: UInt64): Result<true> {
        const found = this.#runtime(runtimeId, "open_persistent_runtime");
        if (found.error !== null) return failure(found.error);
        const unusable = this.#usable(found.value, "open_persistent_runtime");
        if (unusable !== null) return failure(unusable);
        if (!found.value.process.running) {
            return failure(makeError("open_persistent_runtime", "state_error",
                "Persistent runtime process is no longer running",
                [{ pid: found.value.process.child.pid ?? null }]));
        }
        return success(true);
    }

    /** The resident owner must distinguish failed close from incomplete cleanup:
     * a dead, fully reaped runtime must not poison the next conversation Send. */
    hasRuntime(runtimeId: bigint): boolean {
        return this.#runtimes.has(runtimeId);
    }

    #runtime(runtimeId: UInt64, operation: string): Result<RuntimeEntry> {
        const id = uint64(runtimeId, operation, "runtime_id", true);
        if (id.error !== null) return failure(id.error);
        const entry = this.#runtimes.get(id.value);
        return entry === undefined
            ? failure(makeError(operation, "state_error", "Runtime id is not open", [{ runtime_id: id.value.toString() }]))
            : success(entry);
    }

    #usable(entry: RuntimeEntry, operation: string): HHError | null {
        if (entry.reader_error !== null) return entry.reader_error;
        if (entry.fatal_error !== null) return entry.fatal_error;
        if (entry.closing || entry.reader_closed) {
            return makeError(operation, "state_error", entry.closing ? "Runtime is closing" : "Runtime event stream is closed");
        }
        return null;
    }

    async #cleanupOpen(
        original: HHError,
        server?: HubServer,
        processMonitor?: RuntimeProcess,
        connection?: HubConnection,
    ): Promise<Result<never>> {
        const errors = [original];
        processMonitor?.expectGracefulShutdown();
        if (connection !== undefined) {
            const closed = connection.closeTransport();
            if (closed.error !== null) {
                errors.push(closed.error);
                const destroyed = connection.destroyTransport();
                if (destroyed.error !== null) errors.push(destroyed.error);
            }
        }
        if (server !== undefined) {
            const closed = await awaitBoundary(closeServer(server), "open_runtime",
                "listener_cleanup", cleanupDeadlineMs);
            if (closed.error !== null) errors.push(closed.error);
            if (closed.error?.type === "timeout" && connection !== undefined) {
                const destroyed = connection.destroyTransport();
                if (destroyed.error !== null) errors.push(destroyed.error);
            }
        }
        if (processMonitor !== undefined) {
            const exited = await waitForGracefulExit(processMonitor, "open_runtime");
            if (exited.error !== null) errors.push(exited.error);
            if (processMonitor.running) {
                const terminated = processMonitor.terminate();
                if (terminated.error !== null) errors.push(terminated.error);
                else {
                    const reaped = await awaitBoundary(processMonitor.waitForTermination(),
                        "open_runtime", "forced_process_cleanup", cleanupDeadlineMs,
                        [{ pid: processMonitor.child.pid ?? null }]);
                    if (reaped.error !== null) errors.push(reaped.error);
                }
            }
        }
        return failure(combineFailures("open_runtime", "Runtime startup and cleanup encountered failures", errors)!);
    }

    async #close(id: bigint, entry: RuntimeEntry): Promise<Result<RuntimeCloseResult>> {
        const errors: HHError[] = [];
        // A process that already died has no recipient for a shutdown sentinel.
        // The reader will have closed the Hub client after recording that failure.
        // Do not manufacture "Message Hub client is closed" during cleanup.
        if (entry.process.running && entry.reader_error === null && entry.fatal_error === null) {
            const shutdown = await awaitBoundary(entry.connection.shutdown(), "close_runtime",
                "shutdown_delivery", cleanupDeadlineMs, [{ pid: entry.process.child.pid ?? null }]);
            if (shutdown.error !== null) errors.push(shutdown.error);
            if (shutdown.error === null) {
                const stopped = await awaitBoundary(entry.process.waitForExit(), "close_runtime",
                    "native_runtime_shutdown", cleanupDeadlineMs,
                    [{ pid: entry.process.child.pid ?? null }]);
                if (stopped.error !== null) errors.push(stopped.error);
            }
        }
        const closed = entry.connection.closeTransport();
        let transportCleanupFailed = false;
        if (closed.error !== null) {
            errors.push(closed.error);
            recordFailure(entry, closed.error);
            entry.abort_requested = true;
            const destroyed = entry.connection.destroyTransport();
            if (destroyed.error !== null) {
                errors.push(destroyed.error);
                transportCleanupFailed = true;
            }
        }
        if (!transportCleanupFailed) {
            const [serverClosed, reader] = await Promise.all([
                awaitBoundary(entry.close_server(), "close_runtime", "listener_shutdown",
                    cleanupDeadlineMs, [{ pid: entry.process.child.pid ?? null }]),
                awaitBoundary(entry.reader, "close_runtime", "event_reader_shutdown",
                    cleanupDeadlineMs, [{ pid: entry.process.child.pid ?? null }]),
            ]);
            if (serverClosed.error !== null) errors.push(serverClosed.error);
            if (serverClosed.error?.type === "timeout" || reader.error?.type === "timeout") {
                const destroyed = entry.connection.destroyTransport();
                if (destroyed.error !== null) errors.push(destroyed.error);
            }
            if (reader.error !== null) errors.push(reader.error);
        }
        const exited = await waitForGracefulExit(entry.process, "close_runtime");
        if (exited.error !== null) errors.push(exited.error);
        if (entry.process.running) {
            const terminated = entry.process.terminate();
            if (terminated.error !== null) errors.push(terminated.error);
            else {
                const reaped = await awaitBoundary(entry.process.waitForTermination(),
                    "close_runtime", "forced_process_cleanup", cleanupDeadlineMs,
                    [{ pid: entry.process.child.pid ?? null }]);
                if (reaped.error !== null) errors.push(reaped.error);
            }
        }
        if (entry.reader_error !== null) errors.push(entry.reader_error);
        if (entry.fatal_error !== null) errors.push(entry.fatal_error);
        const error = combineFailures("close_runtime", "Runtime shutdown encountered multiple failures", errors);
        if (!entry.process.running && !transportCleanupFailed) {
            entry.stop_process_observer();
            this.#runtimes.delete(id);
        }
        return error === null ? success(exited.value!) : failure(error);
    }
}

const host = new RuntimeHost();

// SESSION_V2_TERMINAL_NOTE(2026-10-12): This library's host lifecycle is
// longer than any one model Send. Keep the native process/PTY owner resident
// under an explicit (runtime config, trusted conversation ID) key.
// Closing a native Session does NOT release its sandbox terminals.
// Releasing a lease makes this same runtime available for the next Send.
// Actual process shutdown remains explicit through close_runtime, or happens
// when the host tears down the plugin and closes the IPC transport.
type Resident = {
    runtime_id: bigint;
    settings_path: string;
    owner_id: string;
    busy: boolean;
    session_open: boolean;
    next_command_id: bigint;
};
const residents = new Map<string, Resident>();
const residentIds = new Map<bigint, string>();
const openings = new Set<string>();

function ownerKey(settingsPath: string, ownerId: string): string {
    return JSON.stringify([settingsPath, ownerId]);
}

export async function openPersistentRuntime(settingsPath: string, ownerId: string) {
    if (typeof settingsPath !== "string" || !settingsPath || settingsPath.includes("\0")
        || typeof ownerId !== "string" || !ownerId || ownerId.length > 160
        || ownerId.split("").some(character => character.charCodeAt(0) < 32))
        return failure(makeError("open_persistent_runtime", "validation_error",
            "A runtime configuration path and a trusted conversation owner ID are required"));
    settingsPath = resolve(settingsPath);
    const key = ownerKey(settingsPath, ownerId);
    const previous = residents.get(key);
    if (previous) {
        if (previous.busy) return failure(makeError("open_persistent_runtime", "state_error",
            "The conversation already has an active Session lease"));
        const healthy = host.checkRuntimeHealth(previous.runtime_id);
        if (healthy.error !== null) return failure(healthy.error);
        previous.busy = true;
        return success({ runtime_id: previous.runtime_id, next_command_id: previous.next_command_id });
    }
    if (openings.has(key)) return failure(makeError("open_persistent_runtime", "state_error",
        "The conversation runtime is currently starting"));
    openings.add(key);
    try {
        const opened = await openRuntime(settingsPath);
        if (opened.error !== null) return opened;
        const resident: Resident = {
            runtime_id: opened.value.runtime_id, settings_path: settingsPath,
            owner_id: ownerId, busy: true,
            next_command_id: 1n, session_open: false,
        };
        residents.set(key, resident);
        residentIds.set(resident.runtime_id, key);
        return success({ runtime_id: resident.runtime_id, next_command_id: resident.next_command_id });
    } finally {
        openings.delete(key);
    }
}

export function recordPersistentCommandId(runtimeId: UInt64, commandId: UInt64) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (key === undefined) return;
    const resident = residents.get(key)!;
    const next = (typeof commandId === "bigint" ? commandId : BigInt(commandId)) + 1n;
    if (next > resident.next_command_id) resident.next_command_id = next;
}

export function recordPersistentSessionState(runtimeId: UInt64, open: boolean) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (key === undefined) return;
    const resident = residents.get(key)!;
    resident.session_open = open;
}

export function validatePersistentRegistration(runtimeId: UInt64, ownerId: string | undefined,
    settingsPath: string | undefined) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (!key) return success(null);
    const entry = residents.get(key)!;
    if (!entry.busy || ownerId !== entry.owner_id
        || settingsPath !== entry.settings_path)
        return failure(makeError("register_session", "permission_denied",
            "Persistent Session owner and runtime policy must match the leased conversation"));
    return success(null);
}

export function releasePersistentRuntime(runtimeId: UInt64) {
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    const key = residentIds.get(id);
    if (!key) return failure(makeError("release_persistent_runtime", "state_error",
        "Runtime is not a persistent conversation lease"));
    const resident = residents.get(key)!;
    if (!resident.busy) return failure(makeError("release_persistent_runtime", "state_error",
        "Conversation runtime lease has already been released"));
    if (resident.session_open) return failure(makeError("release_persistent_runtime", "state_error",
        "Close or cancel the registered Session before releasing its runtime lease"));
    resident.busy = false;
    return success({ released: true, runtime_id: id });
}

export async function openRuntime(settingsPath: string) {
    const executable = await runtimeExecutableRequirement(
        settingsPath,
        "session_runtime_executable",
        "session_runtime_v2",
    );
    return executable.error === null
        ? host.openRuntime(executable.value)
        : failure(executable.error);
}
export function sendRuntime(runtimeId: UInt64, message: unknown) { return host.sendRuntime(runtimeId, message); }
export async function streamRuntimeEvent(runtimeId: UInt64) {
    const value = await host.streamRuntimeEvent(runtimeId);
    if (value.error === null && value.value !== null) {
        const parsed = parseEvent(value.value);
        if (parsed.error === null && parsed.value.source === "sessions_v2"
            && parsed.value.type === "cancel_finished")
            recordPersistentSessionState(runtimeId, false);
    }
    return value;
}
export async function receiveRuntime(runtimeId: UInt64) {
    const streamed = await streamRuntimeEvent(runtimeId);
    if (streamed.error !== null) return failure(streamed.error);
    return streamed.value === null ? success(null) : parseEvent(streamed.value);
}
export async function streamRuntimeEventJson(runtimeId: UInt64) {
    const streamed = await streamRuntimeEvent(runtimeId);
    if (streamed.error !== null) return failure(streamed.error);
    if (streamed.value === null) return success(null);
    return success(JSON.stringify(streamed.value, (_key, value) =>
        typeof value === "bigint"
            ? { $hh_type: "bigint", value: value.toString() }
            : value));
}
export function streamRuntimeError(runtimeId: UInt64) { return host.streamRuntimeError(runtimeId); }
export function executeRuntimeCommand(runtimeId: UInt64, commandId: UInt64, message: unknown) {
    return host.executeRuntimeCommand(runtimeId, commandId, message);
}
export async function closeRuntime(runtimeId: UInt64) {
    // The runtime is still owned by the conversation until native shutdown and
    // transport cleanup finish. Forgetting the lease first loses the only
    // address through which the caller could retry a failed close.
    const closed = await host.closeRuntime(runtimeId);
    const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
    if (closed.error === null || !host.hasRuntime(id)) {
        const key = residentIds.get(id);
        if (key !== undefined) {
            residentIds.delete(id);
            residents.delete(key);
        }
    }
    return closed;
}

/**
 * Direct Node.js API for the native Session V2 process and model configuration.
 * The caller owns request sequencing and session policy.  This module owns only
 * its explicit native command operations and the persistent runtime leases.
 */
/**
 * Direct Node.js API for the native Session V2 process and model configuration.
 * The caller owns request sequencing and session policy.  This module owns only
 * its explicit native command operations and the persistent runtime leases.
 */




export {setCredential} from "./credential.js";

















export type { HHError, Result } from "./error.contract.js";
export type { SessionConfig, StreamingRequestStatus } from "./commands.contract.js";
export type { UInt64 } from "./uint64.contract.js";
export type { SessionCurrent } from "./session_current.contract.js";
export type { BuildSessionConfigInput, MapStaticConfigInput, StaticSessionConfig, ModelSummary } from "./static_config.contract.js";
// Command receipts are a declaration-only wire contract, independent of the
// runtime Public implementation and its persistent native process owner.
export type { CommandResult } from "./runtime/host.events.contract.js";
export type { RuntimeCloseResult } from "./runtime/process.contract.js";


async function execute(
    runtimeId: UInt64, commandId: UInt64, prepared: Result<SessionCommand>,
    sessionState?: { open: boolean },
) {
    if (prepared.error !== null) return failure(prepared.error);
    recordPersistentCommandId(runtimeId, commandId);
    const result = await executeRuntimeCommand(runtimeId, commandId, prepared.value);
    if (result.error === null && sessionState) {
        recordPersistentSessionState(runtimeId, sessionState.open);
    }
    return result;
}

/** Native Session command operations. The arguments are ordinary typed values. */
export const sessionRuntime = {
    openRuntime,
    openPersistentRuntime,
    releasePersistentRuntime,
    closeRuntime,
    sendRuntime,
    receiveRuntime,
    streamRuntimeEvent,
    streamRuntimeEventJson,
    streamRuntimeError,
    executeRuntimeCommand,
    parseEvent,
    invoke: invokeSessionRuntime,

    registerSession(runtimeId: UInt64, commandId: UInt64, config: SessionConfig) {
        const id = typeof runtimeId === "bigint" ? runtimeId : BigInt(runtimeId);
        const existing = residentIds.get(id);
        const leased = existing === undefined ? undefined : residents.get(existing);
        const validated = validatePersistentRegistration(runtimeId,
            config?.conversation?.terminal_owner_id,
            leased?.settings_path);
        if (validated.error !== null) return Promise.resolve(failure(validated.error));
        return execute(runtimeId, commandId, prepareRegisterSession(commandId, config),
            { open: true });
    },
    declareRequest(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareDeclareRequest(commandId));
    },
    closeSession(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareCloseSession(commandId), { open: false });
    },
    startRequest(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareStartRequest(commandId));
    },
    retryRequest(runtimeId: UInt64, commandId: UInt64, failedTurnId: UInt64, originTurnId: UInt64,
        attempt: number, maximum: number) {
        return execute(runtimeId, commandId, prepareRetryRequest(commandId, failedTurnId, originTurnId, attempt, maximum));
    },
    requestStatus(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareRequestStatus(commandId));
    },
    enqueueUserMessage(runtimeId: UInt64, commandId: UInt64, inputId: string, content: string) {
        return execute(runtimeId, commandId, prepareEnqueueUserMessage(commandId, inputId, content));
    },
    approveTool(runtimeId: UInt64, commandId: UInt64, turnId: UInt64, toolIndex: UInt64) {
        if (!isUInt64(runtimeId) || !isUInt64(commandId) || !isUInt64(turnId)
            || !isUInt64(toolIndex) || turnId === 0 || turnId === 0n) {
            return Promise.resolve(failure(makeError("approve_tool", "validation_error",
                "approve_tool requires runtime_id, command_id, turn_id and tool_index as uint64")));
        }
        return execute(runtimeId, commandId, prepareApproveTool(commandId, turnId, toolIndex));
    },
    approveTools(runtimeId: UInt64, commandId: UInt64, turnId: UInt64, toolIndices: UInt64[]) {
        return execute(runtimeId, commandId, prepareApproveTools(commandId, turnId, toolIndices));
    },
    externalToolResult(runtimeId: UInt64, commandId: UInt64, turnId: UInt64, toolIndex: UInt64,
        toolCallId: string, toolName: string, result: { value: unknown; error: unknown }) {
        return execute(runtimeId, commandId,
            prepareExternalToolResult(commandId, turnId, toolIndex, toolCallId, toolName, result));
    },
    completeRequest(runtimeId: UInt64, commandId: UInt64, turnId: UInt64) {
        return execute(runtimeId, commandId, prepareCompleteRequest(commandId, turnId));
    },
    pauseSession(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, preparePauseSession(commandId));
    },
    resumeSession(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareResumeSession(commandId));
    },
    async cancelSession(runtimeId: UInt64, commandId: UInt64) {
        if (!isUInt64(runtimeId) || !isUInt64(commandId)) {
            return failure(makeError("cancel_session", "validation_error",
                "runtime_id and command_id must be uint64"));
        }
        const prepared = prepareCancelSession(commandId);
        if (prepared.error !== null) return failure(prepared.error);
        // Cancellation sends immediately. Waiting for command_finished would
        // deadlock if the native executor is currently blocked inside a tool.
        const sent = await sendRuntime(runtimeId, prepared.value);
        if (sent.error !== null) return failure(sent.error);
        recordPersistentCommandId(runtimeId, commandId);
        return success({ command_id: prepared.value[0], submitted: true });
    },
};

/** Pure/configuration model operations, independent of the native process. */
export const sessionModel = {
    listModels,
    setActiveModel,
    getActiveModel,
    mapStaticConfig,
    buildSessionConfig,
    sessionCurrentFromText,
    setCredential,
    invoke: invokeSessionModel,
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasRuntimeId(value: Record<string, unknown>): value is Record<string, unknown> & { runtime_id: UInt64 } {
    return isUInt64(value.runtime_id);
}

function hasCommandId(value: Record<string, unknown>): value is Record<string, unknown> & {
    runtime_id: UInt64; command_id: UInt64;
} {
    return hasRuntimeId(value) && isUInt64(value.command_id);
}

function isSessionConfig(value: unknown): value is SessionConfig {
    if (!isRecord(value) || !isRecord(value.model) || !isRecord(value.protocol)
        || !isRecord(value.conversation) || !isRecord(value.tools)
        || !isRecord(value.context) || !isRecord(value.runtime)) return false;
    const { model, protocol, conversation, tools, context, runtime } = value;
    return typeof model.id === "string" && typeof model.url === "string"
        && typeof model.credential_signature === "string"
        && (model.transcript === undefined || typeof model.transcript === "boolean")
        && typeof protocol.registry_path === "string"
        && Array.isArray(conversation.history) && isRecord(conversation.current)
        && typeof conversation.compaction_prompt === "string"
        && Array.isArray(tools.definitions) && typeof tools.result_timeout_ms === "number"
        && isUInt64(context.limit_tokens) && isUInt64(context.compact_threshold_tokens)
        && typeof runtime.runtime_path === "string"
        && typeof runtime.session_timeout_ms === "number"
        && (runtime.workspace_read_only === undefined || typeof runtime.workspace_read_only === "boolean")
        && (runtime.host_loopback === undefined || typeof runtime.host_loopback === "boolean")
        && (runtime.filesystem_permissions === undefined
            || (Array.isArray(runtime.filesystem_permissions)
                && runtime.filesystem_permissions.every(entry => isRecord(entry)
                    && Object.keys(entry).sort().join(",") === "access,path"
                    && typeof entry.path === "string" && entry.path.length > 0
                    && (entry.access === "read_only" || entry.access === "read_write"))));
}

function isMapInput(value: unknown): value is MapStaticConfigInput {
    return isRecord(value) && typeof value.workspace_path === "string"
        && typeof value.runtime_config_path === "string"
        && typeof value.model_id === "string"
        && (value.model_override === undefined || isRecord(value.model_override));
}

function isBuildInput(value: unknown): value is BuildSessionConfigInput {
    return isRecord(value) && typeof value.workspace_path === "string"
        && typeof value.runtime_config_path === "string"
        && typeof value.model_id === "string"
        && Array.isArray(value.history)
        && isRecord(value.session_current)
        && (value.static_config === undefined || isRecord(value.static_config))
        && (value.conversation_db_path === undefined || typeof value.conversation_db_path === "string");
}

function invalidInput(operation: string, message: string): Result<never> {
    return failure(makeError(operation, "validation_error", message));
}

/**
 * Named direct calls for consumers composing multiple libraries through one
 * Chat Workspace facade. The names/inputs match the former RPC capabilities,
 * but calls stay in-process and return the library's ordinary Result envelope.
 */
export async function invokeSessionRuntime(name: string, input: unknown): Promise<Result<unknown>> {
    if (!isRecord(input)) {
        return failure(makeError("invoke_session_runtime", "validation_error",
            "API input must be an object", [{ name, input }]));
    }
    const args = input;
    try {
        switch (name) {
            case "register_session":
                if (!hasCommandId(args) || !isSessionConfig(args.config))
                    return invalidInput(name, "register_session requires uint64 IDs and a SessionConfig object");
                return await sessionRuntime.registerSession(args.runtime_id, args.command_id, args.config);
            case "declare_request":
            case "close":
            case "cancel_session":
            case "pause_session":
            case "resume_session":
            case "start_request":
            case "retry_request":
            case "request_status":
                if (!hasCommandId(args))
                    return invalidInput(name, "runtime_id and command_id must be uint64");
                if (name === "declare_request")
                    return await sessionRuntime.declareRequest(args.runtime_id, args.command_id);
                if (name === "close")
                    return await sessionRuntime.closeSession(args.runtime_id, args.command_id);
                if (name === "cancel_session")
                    return await sessionRuntime.cancelSession(args.runtime_id, args.command_id);
                if (name === "pause_session")
                    return await sessionRuntime.pauseSession(args.runtime_id, args.command_id);
                if (name === "resume_session")
                    return await sessionRuntime.resumeSession(args.runtime_id, args.command_id);
                if (name === "start_request")
                    return await sessionRuntime.startRequest(args.runtime_id, args.command_id);
                if (name === "retry_request") {
                    if (!isUInt64(args.failed_turn_id) || !isUInt64(args.origin_turn_id)
                        || typeof args.attempt !== "number"
                        || typeof args.maximum !== "number")
                        return invalidInput(name, "retry_request requires failed_turn_id, origin_turn_id, attempt and maximum");
                    return await sessionRuntime.retryRequest(args.runtime_id, args.command_id,
                        args.failed_turn_id, args.origin_turn_id, args.attempt, args.maximum);
                }
                return await sessionRuntime.requestStatus(args.runtime_id, args.command_id);
            case "approve_tool":
                if (!hasCommandId(args) || !isUInt64(args.turn_id) || !isUInt64(args.tool_index))
                    return invalidInput(name, "approve_tool requires uint64 runtime_id, command_id, turn_id and tool_index");
                return await sessionRuntime.approveTool(args.runtime_id, args.command_id, args.turn_id, args.tool_index);
            case "approve_tools":
                if (!hasCommandId(args) || !isUInt64(args.turn_id) || !Array.isArray(args.tool_indices))
                    return invalidInput(name, "approve_tools requires uint64 IDs and an array of tool indices");
                return await sessionRuntime.approveTools(args.runtime_id, args.command_id, args.turn_id,
                    args.tool_indices);
            case "enqueue_user_message":
                if (!hasCommandId(args) || typeof args.input_id !== "string" || typeof args.content !== "string")
                    return invalidInput(name,
                        "enqueue_user_message requires runtime_id, command_id, input_id and content");
                return await sessionRuntime.enqueueUserMessage(args.runtime_id, args.command_id,
                    args.input_id, args.content);
            case "external_tool_result":
                if (!hasCommandId(args) || !isUInt64(args.turn_id) || !isUInt64(args.tool_index)
                    || typeof args.tool_call_id !== "string" || typeof args.tool_name !== "string"
                    || !isRecord(args.result) || !Object.hasOwn(args.result, "value")
                    || !Object.hasOwn(args.result, "error"))
                    return invalidInput(name, "external_tool_result requires uint64 IDs and correlated tool result");
                return await sessionRuntime.externalToolResult(args.runtime_id, args.command_id,
                    args.turn_id, args.tool_index, args.tool_call_id, args.tool_name,
                    { value: args.result.value, error: args.result.error });
            case "complete_request":
                if (!hasCommandId(args) || !isUInt64(args.turn_id))
                    return invalidInput(name, "complete_request requires uint64 runtime_id, command_id and turn_id");
                return await sessionRuntime.completeRequest(args.runtime_id, args.command_id, args.turn_id);
            case "open_runtime":
                if (typeof args.settings_path !== "string")
                    return invalidInput(name, "settings_path must be a string");
                return await openRuntime(args.settings_path);
            case "open_persistent_runtime":
                if (typeof args.settings_path !== "string" || typeof args.terminal_owner_id !== "string")
                    return invalidInput(name, "settings_path and terminal_owner_id must be strings");
                return await openPersistentRuntime(args.settings_path, args.terminal_owner_id);
            case "release_persistent_runtime":
            case "close_runtime":
            case "receive":
            case "stream_event":
            case "stream_event_json":
            case "stream_error":
            case "send":
                if (!hasRuntimeId(args))
                    return invalidInput(name, "runtime_id must be uint64");
                if (name === "release_persistent_runtime") return releasePersistentRuntime(args.runtime_id);
                if (name === "close_runtime") return await closeRuntime(args.runtime_id);
                if (name === "receive") return await receiveRuntime(args.runtime_id);
                if (name === "stream_event") return await streamRuntimeEvent(args.runtime_id);
                if (name === "stream_event_json") return await streamRuntimeEventJson(args.runtime_id);
                if (name === "stream_error") return streamRuntimeError(args.runtime_id);
                return await sendRuntime(args.runtime_id, args.message);
            case "parse_event":
                return parseEvent(args.raw);
            case "set_credential":
                if (typeof args.settings_path !== "string"
                    || typeof args.credential_signature !== "string"
                    || typeof args.raw_api_key !== "string")
                    return invalidInput(name, "Credential requires string settings_path, credential_signature and raw_api_key");
                return await setCredential(args.settings_path, args.credential_signature, args.raw_api_key);
            case "map_static_config":
                if (!isMapInput(args)) return invalidInput(name, "Missing static configuration fields");
                return await mapStaticConfig(args);
            case "build_session_config":
                if (!isBuildInput(args)) return invalidInput(name, "Missing Session configuration fields");
                return await buildSessionConfig(args);
            case "session_current_from_text":
                return sessionCurrentFromText(args.text);
            default:
                return failure(makeError("invoke_session_runtime", "validation_error",
                    "Unsupported Session Runtime operation", [{ name }]));
        }
    } catch (error) {
        return failure(normalizeError(error, "invoke_session_runtime", "validation_error", [{ name }]));
    }
}

export async function invokeSessionModel(name: string, input: unknown): Promise<Result<unknown>> {
    if (!isRecord(input)) {
        return failure(makeError("invoke_session_model", "validation_error",
            "API input must be an object", [{ name, input }]));
    }
    const args = input;
    try {
        switch (name) {
            case "list_models":
                if (typeof args.runtime_config_path !== "string")
                    return invalidInput(name, "runtime_config_path must be a string");
                return await listModels(args.runtime_config_path);
            case "get_active_model":
                if (typeof args.runtime_config_path !== "string")
                    return invalidInput(name, "runtime_config_path must be a string");
                return await getActiveModel(args.runtime_config_path);
            case "set_active_model":
                if (args.reasoning_effort !== null && typeof args.reasoning_effort !== "string") {
                    return failure(makeError("set_active_model", "validation_error",
                        "reasoning_effort must be a non-empty string or null"));
                }
                if (typeof args.runtime_config_path !== "string" || typeof args.model_id !== "string")
                    return invalidInput(name, "runtime_config_path and model_id must be strings");
                return await setActiveModel(args.runtime_config_path, args.model_id, args.reasoning_effort);
            default:
                return failure(makeError("invoke_session_model", "validation_error",
                    "Unsupported Session Model operation", [{ name }]));
        }
    } catch (error) {
        return failure(normalizeError(error, "invoke_session_model", "validation_error", [{ name }]));
    }
}

// Session command Public owner retains the identical model selection and projection policy.
type ObjectValue = Record<string, unknown>;
function modelEfforts(model: ObjectValue, field: string): string[] {
    if (model.reasoning_efforts === undefined) return [];
    if (!Array.isArray(model.reasoning_efforts)) throw new Error(field + " must be a string array");
    const efforts = model.reasoning_efforts.map((item, index) =>
        stringValue(item, field + "[" + index + "]"));
    if (new Set(efforts).size !== efforts.length) throw new Error(field + " must not contain duplicates");
    if (efforts.length && model.reasoning_effort !== undefined
        && !efforts.includes(stringValue(model.reasoning_effort, "model.reasoning_effort"))) {
        throw new Error("model.reasoning_effort must be included in reasoning_efforts");
    }
    return efforts;
}

function isObjectValue(value: unknown): value is ObjectValue {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectValue(value: unknown, field: string): ObjectValue {
    if (!isObjectValue(value)) {
        throw new Error(`${field} must be an object`);
    }
    return value;
}

function stringValue(value: unknown, field: string, allowEmpty = false): string {
    if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
        throw new Error(`${field} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
    }
    return value;
}

function booleanValue(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
    return value;
}

function integerValue(value: unknown, field: string, allowMinusOne = false): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value))
        throw new Error(`${field} must be an integer`);
    const result = value;
    if (allowMinusOne ? result !== -1 && result <= 0 : result < 0) {
        throw new Error(`${field} has an invalid value`);
    }
    return result;
}

function positiveInteger(value: unknown, field: string): number {
    const result = integerValue(value, field);
    if (result <= 0) throw new Error(`${field} must be positive`);
    return result;
}

/** Resolve the protocol registry from the caller's config, independent of the
 * published library's location inside an SDK or node_modules. */
function protocolRegistryPath(runtimeConfigPath: string, workspacePath?: string): string {
    const alongsideRuntime = resolve(dirname(resolve(runtimeConfigPath)), "model_protocol.json");
    if (existsSync(alongsideRuntime) || workspacePath === undefined) return alongsideRuntime;
    return resolve(workspacePath, "configs/model_protocol.json");
}

function vendorForProtocol(value: unknown, registryPath: string): string {
    const protocolId = stringValue(value, "model.protocol_id");
    const parsed: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
    const registry = objectValue(parsed, "protocol registry");
    const protocols = objectValue(registry.protocols, "protocols");
    const transport = objectValue(protocols[protocolId], "selected protocol").transport_provider;
    return stringValue(transport, "protocol.transport_provider");
}

function providerTransport(providerId: unknown, runtimeConfigPath: string,
    overrideTransport?: unknown): "http_sse" {
    const id = stringValue(providerId, "model.provider_id");
    if (overrideTransport !== undefined) {
        const transport = stringValue(overrideTransport, "model.transport_id");
        if (transport !== "http_sse") throw new Error("Unsupported model.transport_id: " + transport);
        return transport;
    }
    const path = join(dirname(resolve(runtimeConfigPath)), "providers.toml");
    const registry = objectValue(parse(readFileSync(path, "utf8")), "providers");
    if (!Array.isArray(registry.provider)) throw new Error("providers.toml must declare [[provider]]");
    const providers = registry.provider.map((entry, index) => objectValue(entry, `provider[${index}]`));
    const ids = providers.map(entry => stringValue(entry.id, "provider.id"));
    if (new Set(ids).size !== ids.length) throw new Error("Duplicate provider.id");
    const selected = providers.find(entry => entry.id === id);
    if (!selected) throw new Error("Unknown model.provider_id: " + id);
    const transport = stringValue(selected.transport, "provider.transport");
    if (transport !== "http_sse") throw new Error("Unsupported provider.transport: " + transport);
    return transport;
}

function configuredPath(configFile: string, value: unknown, field: string): string {
    const configured = stringValue(value, field);
    if (isAbsolute(configured) || /^[A-Za-z]:[\\/]/.test(configured) || configured.startsWith("\\\\")) {
        return configured;
    }
    return resolve(dirname(configFile), configured);
}

function activeModel(settings: ObjectValue, selectedModelId: string, runtimeConfigPath: string,
    registryPath: string,
    volatile = false): {
    credential_signature: string;
    url: string;
    provider_id: string;
    protocol_id: string;
    transport_id: "http_sse";
    reasoning_effort?: string;
    include_thinking_in_history: boolean;
    transcript: boolean;
    model_id: string;
    context_limit: number;
    compact_threshold: number;
    compaction_prompt_path: string;
    multimodal: ModelModality[];
} {
    const activeId = stringValue(selectedModelId, "model_id");
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    const matches = settings.model
        .map((value, index) => objectValue(value, `model[${index}]`))
        .filter((model) => model.model_id === activeId);
    if (matches.length === 0) throw new Error(`active_model was not found: ${activeId}`);
    if (matches.length > 1) throw new Error(`active_model is duplicated: ${activeId}`);
    const model = matches[0];
    const protocolId = stringValue(model.protocol_id, "model.protocol_id");
    vendorForProtocol(protocolId, registryPath);
    return {
        credential_signature: stringValue(model.credential_id, "model.credential_id"),
        url: stringValue(model.active_endpoint, "model.active_endpoint"),
        provider_id: stringValue(model.provider_id, "model.provider_id"),
        protocol_id: protocolId,
        transport_id: providerTransport(model.provider_id, runtimeConfigPath,
            volatile ? model.transport_id : undefined),
        ...(model.reasoning_effort === undefined || model.reasoning_effort === null
            ? {} : { reasoning_effort: stringValue(model.reasoning_effort, "model.reasoning_effort") }),
        include_thinking_in_history: model.include_thinking_in_history === undefined
            ? true : booleanValue(model.include_thinking_in_history, "model.include_thinking_in_history"),
        transcript: model.transcript === undefined ? true : booleanValue(model.transcript, "model.transcript"),
        model_id: stringValue(model.model_id, "model.model_id"),
        context_limit: positiveInteger(model.context_limit, "model.context_limit"),
        compact_threshold: integerValue(model.compact_threshold, "model.compact_threshold"),
        compaction_prompt_path: stringValue(model.compaction_prompt_path, "model.compaction_prompt_path"),
        multimodal: modelMultimodal(model, "model.multimodal"),
    };
}

export async function getActiveModel(runtimeConfigPath: string): Promise<Result<ModelSummary>> {
    const operation = "get_active_model";
    try {
        const { settings } = await settingsFromRuntime(runtimeConfigPath);
        const activeId = stringValue(settings.active_model, "active_model");
        const matches = modelSummaries(settings, runtimeConfigPath).filter((model) => model.model_id === activeId);
        if (matches.length === 0) {
            return failure(makeError(operation, "configuration_error", `active_model was not found: ${activeId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: activeId },
            ]));
        }
        if (matches.length > 1) {
            return failure(makeError(operation, "configuration_error", `active_model is duplicated: ${activeId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: activeId },
            ]));
        }
        return success(matches[0]);
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [
            { runtime_config_path: resolve(runtimeConfigPath) },
        ]));
    }
}

function modelSummaries(settings: ObjectValue, runtimeConfigPath: string): ModelSummary[] {
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    const registryPath = protocolRegistryPath(runtimeConfigPath);
    return settings.model.map((value, index) => {
        const model = objectValue(value, `model[${index}]`);
        // Validate the static provider independently of the protocol vendor.
        providerTransport(model.provider_id, runtimeConfigPath);
        return {
            // Provider is the protocol's usage/history vendor for existing UI/DB metadata.
            // Physical provider ownership is model.provider_id, never inferred from URL.
            provider: vendorForProtocol(model.protocol_id, registryPath),
            model_id: stringValue(model.model_id, `model[${index}].model_id`),
            name: stringValue(model.name, `model[${index}].name`),
            credential_signature: stringValue(model.credential_id, `model[${index}].credential_id`),
            context_limit: positiveInteger(model.context_limit, `model[${index}].context_limit`),
            reasoning_efforts: modelEfforts(model, `model[${index}].reasoning_efforts`),
            multimodal: modelMultimodal(model, `model[${index}].multimodal`),
            ...(model.reasoning_effort === undefined ? {}
                : { reasoning_effort: stringValue(model.reasoning_effort, `model[${index}].reasoning_effort`) }),
        };
    });
}

async function settingsFromRuntime(runtimeConfigPath: string): Promise<{ settings: ObjectValue; settingsPath: string }> {
    const runtimePath = resolve(runtimeConfigPath);
    const runtimeSource = parse(await readFile(runtimePath, "utf8")) as ObjectValue;
    if (runtimeSource.version !== 2) throw new Error("Only runtimev2.toml is supported");
    const settingsPath = join(dirname(runtimePath), "settings.toml");
    return { settings: parse(await readFile(settingsPath, "utf8")), settingsPath };
}

export async function listModels(runtimeConfigPath: string): Promise<Result<ModelSummary[]>> {
    const operation = "list_models";
    try {
        const { settings } = await settingsFromRuntime(runtimeConfigPath);
        return success(modelSummaries(settings, runtimeConfigPath));
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{ runtime_config_path: resolve(runtimeConfigPath) }]));
    }
}

export async function setActiveModel(
    runtimeConfigPath: string, modelId: string, reasoningEffort: string | null,
): Promise<Result<true>> {
    const operation = "set_active_model";
    try {
        if (typeof modelId !== "string" || modelId.length === 0) {
            return failure(makeError(operation, "validation_error", "model_id must be a non-empty string"));
        }
        if (reasoningEffort !== null
            && (typeof reasoningEffort !== "string" || reasoningEffort.length === 0)) {
            return failure(makeError(operation, "validation_error", "reasoning_effort must be a non-empty string or null"));
        }
        const { settings, settingsPath } = await settingsFromRuntime(runtimeConfigPath);
        const models = modelSummaries(settings, runtimeConfigPath);
        const modelIndex = models.findIndex((model) => model.model_id === modelId);
        if (modelIndex < 0) {
            return failure(makeError(operation, "configuration_error", `model was not found: ${modelId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: modelId },
            ]));
        }
        if (models.filter((model) => model.model_id === modelId).length !== 1) {
            return failure(makeError(operation, "configuration_error", `model_id is duplicated: ${modelId}`));
        }
        if (reasoningEffort !== null && !models[modelIndex]?.reasoning_efforts.includes(reasoningEffort)) {
            return failure(makeError(operation, "validation_error", "reasoning_effort is not supported by model", [
                { model_id: modelId, reasoning_effort: reasoningEffort },
            ]));
        }

        const source = await readFile(settingsPath, "utf8");
        const pattern = /^([ \t]*active_model[ \t]*=[ \t]*)("(?:\\.|[^"\r\n])*")([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
        if (!pattern.test(source)) {
            return failure(makeError(operation, "configuration_error", "active_model is missing from settings", [
                { settings_path: settingsPath },
            ]));
        }
        let changed = source;
        if (reasoningEffort !== null) {
            // Keep source edits limited to the selected model table (TOML is not reserialized).
            const headers = [...source.matchAll(/^[ \t]*\[\[model\]\][ \t]*(?:#[^\r\n]*)?(?=\r?$)/gm)];
            if (headers.length !== models.length) {
                return failure(makeError(operation, "configuration_error", "model tables do not match settings", [
                    { settings_path: settingsPath },
                ]));
            }
            const start = headers[modelIndex]?.index;
            if (start === undefined) {
                return failure(makeError(operation, "configuration_error", "selected model table is missing", [
                    { settings_path: settingsPath, model_id: modelId },
                ]));
            }
            const end = headers[modelIndex + 1]?.index ?? source.length;
            let section = source.slice(start, end);
            const effortLine = /^([ \t]*reasoning_effort[ \t]*=[ \t]*)(?:"(?:\\.|[^"\r\n])*"|'[^'\r\n]*')([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
            if (effortLine.test(section)) {
                section = section.replace(effortLine, (_match, prefix: string, suffix: string) =>
                    `${prefix}${JSON.stringify(reasoningEffort)}${suffix}`);
            } else {
                const firstLineEnd = section.indexOf("\n");
                if (firstLineEnd < 0) {
                    return failure(makeError(operation, "configuration_error", "invalid model table", [
                        { settings_path: settingsPath, model_id: modelId },
                    ]));
                }
                const newline = source.includes("\r\n") ? "\r\n" : "\n";
                section = section.slice(0, firstLineEnd + 1)
                    + `reasoning_effort = ${JSON.stringify(reasoningEffort)}${newline}`
                    + section.slice(firstLineEnd + 1);
            }
            changed = source.slice(0, start) + section + source.slice(end);
        }
        changed = changed.replace(pattern, (_match, prefix: string, _old: string, suffix: string) =>
            `${prefix}${JSON.stringify(modelId)}${suffix}`);
        if (changed !== source) await writeFile(settingsPath, changed, "utf8");
        return success(true);
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [
            { runtime_config_path: resolve(runtimeConfigPath), model_id: modelId },
        ]));
    }
}

export async function mapStaticConfig(input: MapStaticConfigInput): Promise<Result<StaticSessionConfig>> {
    const operation = "map_static_config";
    if (
        typeof input.workspace_path !== "string"
        || input.workspace_path.length === 0
        || input.workspace_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "workspace_path must be a non-empty path"));
    }
    if (
        typeof input.runtime_config_path !== "string"
        || input.runtime_config_path.length === 0
        || input.runtime_config_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "runtime_config_path must be a non-empty path"));
    }
    if (typeof input.model_id !== "string" || input.model_id.length === 0) {
        return failure(makeError(operation, "validation_error", "model_id must be a non-empty string"));
    }

    const runtimeConfigPath = resolve(input.runtime_config_path);
    try {
        const runtimeSource = parse(await readFile(runtimeConfigPath, "utf8")) as ObjectValue;
        if (runtimeSource.version !== 2) throw new Error("Only runtimev2.toml is supported");
        const runtime = objectValue(runtimeSource.runtime, "runtime");
        const { settings, settingsPath } = await settingsFromRuntime(runtimeConfigPath);
        const registryPath = protocolRegistryPath(runtimeConfigPath, input.workspace_path);
        const model = input.model_override === undefined
            ? activeModel(settings, input.model_id, runtimeConfigPath, registryPath)
            : activeModel({ model: [input.model_override] }, input.model_id, runtimeConfigPath, registryPath, true);

        // SESSION_V2: tool definitions are declared by the independent V2
        // runtime policy, never inherited from settings.toml's V1 location.
        const definitionsEntry = objectValue(
            objectValue(runtimeSource.runtime, "runtime").tool_definitions,
            "runtime.tool_definitions",
        );
        const toolDefinitionsPath = configuredPath(
            runtimeConfigPath, definitionsEntry.path, "runtime.tool_definitions.path",
        );
        const compactionPromptPath = configuredPath(
            settingsPath,
            model.compaction_prompt_path,
            "model.compaction_prompt_path",
        );
        const [toolDefinitionsText, compactionPrompt] = await Promise.all([
            readFile(toolDefinitionsPath, "utf8"),
            readFile(compactionPromptPath, "utf8"),
        ]);
        const toolDefinitions: unknown = JSON.parse(toolDefinitionsText);
        if (!Array.isArray(toolDefinitions)) {
            throw new Error("tool_definitions_path must contain a JSON array");
        }
        // A text-only model must not see a tool whose success requires image
        // input. The native Session still validates image refs at its boundary.
        const visibleDefinitions = model.multimodal.includes("image")
            ? toolDefinitions
            : toolDefinitions.filter((entry) => {
                const definition = objectValue(entry, "tool definition");
                const functionDefinition = objectValue(definition.function, "tool.function");
                return !isImageTool(functionDefinition.name);
            });
        const configuredGroups = runtime.tool_groups === undefined
            ? {} : objectValue(runtime.tool_groups, "runtime.tool_groups");
        const groups: Record<string, unknown[]> = {};
        const allNames = new Set<string>();
        const validateDefinitions = (entries: unknown[], location: string): void => {
            for (const [index, item] of entries.entries()) {
                const fn = objectValue(objectValue(item, `${location}[${index}]`).function, "function");
                const name = stringValue(fn.name, "function.name");
                objectValue(fn.parameters, "function.parameters");
                if (allNames.has(name)) throw new Error(`Duplicate tool definition: ${name}`);
                allNames.add(name);
            }
        };
        validateDefinitions(visibleDefinitions, "tools.definitions");
        for (const [groupName, groupEntry] of Object.entries(configuredGroups)) {
            if (!/^[a-z][a-z0-9_]*$/.test(groupName)) throw new Error(`Invalid tool group: ${groupName}`);
            const entry = objectValue(groupEntry, `runtime.tool_groups.${groupName}`);
            const path = configuredPath(runtimeConfigPath, entry.path, `runtime.tool_groups.${groupName}.path`);
            const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
            if (!Array.isArray(parsed)) throw new Error(`Tool group must be an array: ${groupName}`);
            const visible = model.multimodal.includes("image") ? parsed : parsed.filter((item) =>
                !isImageTool(objectValue(objectValue(item, "tool definition").function, "tool.function").name));
            validateDefinitions(visible, `tools.groups.${groupName}`);
            groups[groupName] = visible;
        }

        return success({
            model: {
                id: model.model_id, url: model.url,
                provider_id: model.provider_id,
                protocol_id: model.protocol_id,
                transport_id: model.transport_id,
                credential_signature: model.credential_signature,
                transcript: model.transcript,
                multimodal: model.multimodal,
                ...(model.reasoning_effort ? { reasoning_effort: model.reasoning_effort } : {}),
            },
            protocol: {
                registry_path: registryPath,
                include_thinking_in_history: model.include_thinking_in_history,
            },
            conversation: { compaction_prompt: compactionPrompt },
            tools: {
                definitions: visibleDefinitions,
                groups,
                result_timeout_ms: integerValue(runtime.tool_result_timeout_ms, "runtime.tool_result_timeout_ms", true),
            },
            context: {
                limit_tokens: model.context_limit, compact_threshold_tokens: model.compact_threshold,
            },
            runtime: {
                runtime_path: runtimeConfigPath,
                session_timeout_ms: integerValue(runtime.session_timeout_ms, "runtime.session_timeout_ms", true),
            },
        });
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{
            runtime_config_path: runtimeConfigPath,
            workspace_path: input.workspace_path,
        }]));
    }
}

function isStaticSessionConfig(value: unknown): value is StaticSessionConfig {
    if (!isRecord(value) || !isRecord(value.model) || !isRecord(value.protocol)
        || !isRecord(value.conversation) || !isRecord(value.tools)
        || !isRecord(value.context) || !isRecord(value.runtime)) return false;
    return typeof value.model.id === "string" && typeof value.model.url === "string"
        && typeof value.model.credential_signature === "string"
        && typeof value.model.provider_id === "string"
        && typeof value.model.protocol_id === "string"
        && value.model.transport_id === "http_sse"
        && (value.model.reasoning_effort === undefined || typeof value.model.reasoning_effort === "string")
        && (value.model.transcript === undefined || typeof value.model.transcript === "boolean")
        && (value.model.multimodal === undefined || Array.isArray(value.model.multimodal)
            && value.model.multimodal.every(item => ["image", "video", "audio"].includes(item)))
        && typeof value.protocol.registry_path === "string"
        && (value.protocol.include_thinking_in_history === undefined
            || typeof value.protocol.include_thinking_in_history === "boolean")
        && typeof value.conversation.compaction_prompt === "string"
        && (value.conversation.context_prompt === undefined || typeof value.conversation.context_prompt === "string")
        && Array.isArray(value.tools.definitions) && typeof value.tools.result_timeout_ms === "number"
        && (value.tools.groups === undefined || isRecord(value.tools.groups)
            && Object.values(value.tools.groups).every(Array.isArray))
        && isUInt64(value.context.limit_tokens) && isUInt64(value.context.compact_threshold_tokens)
        && typeof value.runtime.runtime_path === "string"
        && typeof value.runtime.session_timeout_ms === "number";
}
/** Check the supplied snapshot against the selected Send and the existing
 * native registration schema. This does not access the filesystem or registry. */
function trustedStaticConfig(input: BuildSessionConfigInput): Result<StaticSessionConfig> {
    const value: unknown = input.static_config;
    const invalid = (field: string, message: string) => failure(makeError(
        "build_session_config", "validation_error", message, [{ field }]));
    if (!isStaticSessionConfig(value))
        return invalid("static_config", "Trusted static_config must contain all six Session groups");
    if (Object.keys(value).some(key => !["model", "protocol", "conversation", "tools", "context", "runtime"].includes(key)))
        return invalid("static_config", "Trusted static_config contains an unknown Session group");
    if (value.model.id !== input.model_id)
        return invalid("static_config.model.id", "Trusted static_config model does not match selected model_id");
    if (value.runtime.runtime_path !== resolve(input.runtime_config_path))
        return invalid("static_config.runtime.runtime_path", "Trusted static_config runtime policy does not match this Send");
    if (Object.keys(value.runtime).some(field => !["runtime_path", "session_timeout_ms"].includes(field)))
        return invalid("static_config.runtime", "Static config cannot contain executor or tool permission policy");
    if (Object.hasOwn(value.conversation, "history") || Object.hasOwn(value.conversation, "current"))
        return invalid("static_config.conversation", "Static configuration must not contain history or current input");
    if (typeof value.conversation.compaction_prompt !== "string")
        return invalid("static_config.conversation.compaction_prompt", "Static compaction_prompt must be a string");
    if (!Number.isSafeInteger(value.runtime.session_timeout_ms)
        || (value.runtime.session_timeout_ms !== -1 && value.runtime.session_timeout_ms <= 0))
        return invalid("static_config.runtime.session_timeout_ms", "Static Session timeout is invalid");
    // The real IPC endpoint is allocated by Chat for each Send *after* this
    // static snapshot. Exercise the native schema with a validation-only route.
    const candidate = { ...value, runtime: { ...value.runtime, tool_executor: {
        endpoint: "\\\\.\\pipe\\hh-session-tool-static-check", address: "tool.execution",
    } }, conversation: {
        ...value.conversation, history: input.history, current: input.session_current,
    } };
    const checked = prepareRegisterSession(1n, candidate);
    if (checked.error !== null)
        return failure(makeError("build_session_config", "validation_error",
            "Trusted static_config failed native registration validation",
            [{ field: "static_config" }], [checked.error]));
    return success(value);
}

export async function buildSessionConfig(input: BuildSessionConfigInput): Promise<Result<SessionConfig>> {
    const operation = "build_session_config";
    if (!Array.isArray(input.history)) {
        return failure(makeError(operation, "validation_error", "history must be an array"));
    }
    if (!isRecord(input.session_current)) {
        return failure(makeError(operation, "validation_error", "session_current must be an object"));
    }
    if (!Array.isArray(input.session_current.messages))
        return failure(makeError(operation, "validation_error", "session_current.messages must be an array"));
    if (input.conversation_db_path !== undefined
        && (typeof input.conversation_db_path !== "string"
        || !isAbsolute(input.conversation_db_path)
        || input.conversation_db_path.includes("\0"))) {
        return failure(makeError(operation, "validation_error",
            "conversation_db_path must be an absolute path from the trusted Host"));
    }
    const mapped = input.static_config === undefined
        ? await mapStaticConfig(input)
        : trustedStaticConfig(input);
    if (mapped.error !== null) return failure(mapped.error);
    try {
        const includeThinking = mapped.value.protocol.include_thinking_in_history ?? true;
        const projected = projectImageHistory(
            projectThinkingHistory(input.history, includeThinking),
            projectThinkingCurrent(objectValue(input.session_current, "session_current"), includeThinking),
            mapped.value.model.multimodal?.includes("image") ?? false,
        );
        return success({
            ...mapped.value,
            conversation: {
                ...mapped.value.conversation,
                history: projected.history,
                current: projected.current,
                ...(input.conversation_db_path === undefined
                    ? {}
                    : { conversation_db_path: input.conversation_db_path }),
            },
        });
    } catch (cause) {
        return failure(normalizeError(cause, operation, "validation_error"));
    }
}
