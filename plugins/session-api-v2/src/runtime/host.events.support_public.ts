import { uint64 } from "../commands.js";
import { eventError, parseEvent, type RuntimeEvent } from "../events.js";
import { combineFailures, failure, makeError, normalizeError, success, type HHError, type Result } from "../error.shared_leaf.js";
import type { HubConnection } from "./hub-transport.js";
import type { RuntimeCloseResult, RuntimeProcess } from "./process.js";

// This is a single Public-owned event/receipt responsibility. The reader and
// waiter state must share one owner: splitting them into dependent leaves made
// dispatch, cancellation and cleanup cross invisible internal boundaries.
export type CommandResult = {
    command_id: import("../commands.js").UInt64;
    state: string;
    result: unknown;
};

export type RuntimeEntry = {
    connection: HubConnection;
    process: RuntimeProcess;
    close_server: () => Promise<Result<void>>;
    raw_events: unknown[];
    stream_waiters: Array<(result: Result<unknown | null>) => void>;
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

export function nextEvent(entry: RuntimeEntry): Promise<Result<unknown | null>> {
    if (entry.raw_events.length > 0) return Promise.resolve(success(entry.raw_events.shift()));
    if (entry.reader_error !== null) return Promise.resolve(failure(entry.reader_error));
    if (entry.reader_closed) return Promise.resolve(success(null));
    return new Promise((resolve) => { entry.stream_waiters.push(resolve); });
}

export function nextError(entry: RuntimeEntry): Promise<Result<HHError | null>> {
    if (entry.error_events.length > 0) return Promise.resolve(success(entry.error_events.shift()!));
    if (entry.reader_error !== null) return Promise.resolve(failure(entry.reader_error));
    if (entry.reader_closed) return Promise.resolve(success(null));
    return new Promise((resolve) => { entry.error_waiters.push(resolve); });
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
