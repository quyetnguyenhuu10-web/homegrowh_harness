import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { HubServer, type HubConnection } from "./hub-transport.js";
import { uint64, type UInt64 } from "../commands.js";
import { eventError, parseEvent, type RuntimeEvent } from "../events.js";
import { combineFailures, failure, makeError, normalizeError, success, type HHError, type Result } from "../error.shared_leaf.js";
import { failCommands, nextError, nextEvent, processFailure, readEvents, recordFailure,
    type CommandResult, type RuntimeEntry } from "./host.events.support_public.js";
import { RuntimeProcess, type RuntimeCloseResult } from "./process.js";
import type { RuntimeExecutable } from "../settings.js";

export const sessionRuntimeProtocolVersion = 3;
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
            new Promise<Result<T>>((resolve) => {
                timeout = setTimeout(() => resolve(failure(makeError(operation, "timeout",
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
        new Promise<Result<RuntimeCloseResult>>((resolve) => {
            setTimeout(() => resolve(failure(makeError(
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
                        "Session runtime ready handshake requires protocol version 3",
                        [{ expected_protocol_version: sessionRuntimeProtocolVersion,
                            protocol_version: ready.value.protocol_version ?? null, raw: received.value }]),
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
        const completed = new Promise<Result<CommandResult>>((resolve) => {
            entry.command_waiters.set(id.value, resolve);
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
