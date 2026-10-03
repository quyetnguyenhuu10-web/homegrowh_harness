import type { IpcConnection } from "@hh/ipc-client";
import type { UInt64 } from "../commands.js";
import { combineFailures, failure, success, type HHError, type Result } from "../error.js";
import type { RuntimeCloseResult, RuntimeProcess } from "./process.js";

export type CommandResult = {
    command_id: UInt64;
    session_id?: UInt64;
    state: string;
    result: unknown;
};

type StreamWaiter<T> = (result: Result<T | null>) => void;

export type SessionStream = {
    raw_events: unknown[];
    event_waiters: Array<StreamWaiter<unknown>>;
    error_events: HHError[];
    error_waiters: Array<StreamWaiter<HHError>>;
};

export type RuntimeEntry = {
    connection: IpcConnection;
    process: RuntimeProcess;
    server_closing: Promise<Result<void>>;
    session_streams: Map<bigint, SessionStream>;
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
    failSessionStreams(entry, entry.reader_error);
    return entry.reader_error;
}

export function finishStreams(entry: RuntimeEntry): void {
    entry.reader_closed = true;
    for (const stream of entry.session_streams.values()) {
        for (const waiter of stream.event_waiters.splice(0)) waiter(success(null));
        for (const waiter of stream.error_waiters.splice(0)) waiter(success(null));
    }
}

function key(sessionId: UInt64): bigint {
    return typeof sessionId === "bigint" ? sessionId : BigInt(sessionId);
}

function sessionStream(entry: RuntimeEntry, sessionId: UInt64): SessionStream {
    const id = key(sessionId);
    let stream = entry.session_streams.get(id);
    if (stream === undefined) {
        stream = { raw_events: [], event_waiters: [], error_events: [], error_waiters: [] };
        entry.session_streams.set(id, stream);
    }
    return stream;
}

export function failSessionStreams(entry: RuntimeEntry, error: HHError): void {
    for (const stream of entry.session_streams.values()) {
        for (const waiter of stream.event_waiters.splice(0)) waiter(failure(error));
        for (const waiter of stream.error_waiters.splice(0)) waiter(failure(error));
    }
}

export function pushEvent(entry: RuntimeEntry, sessionId: UInt64, raw: unknown): void {
    const stream = sessionStream(entry, sessionId);
    const waiter = stream.event_waiters.shift();
    if (waiter !== undefined) waiter(success(raw));
    else stream.raw_events.push(raw);
}

export function pushError(entry: RuntimeEntry, sessionId: UInt64, error: HHError): void {
    const stream = sessionStream(entry, sessionId);
    const waiter = stream.error_waiters.shift();
    if (waiter !== undefined) waiter(success(error));
    else stream.error_events.push(error);
}

export function nextEvent(entry: RuntimeEntry, sessionId: UInt64): Promise<Result<unknown | null>> {
    const stream = sessionStream(entry, sessionId);
    if (stream.raw_events.length > 0) return Promise.resolve(success(stream.raw_events.shift()));
    const fatal = entry.reader_error ?? entry.fatal_error;
    if (fatal !== null) return Promise.resolve(failure(fatal));
    if (entry.reader_closed) return Promise.resolve(success(null));
    return new Promise((resolve) => { stream.event_waiters.push(resolve); });
}

export function nextError(entry: RuntimeEntry, sessionId: UInt64): Promise<Result<HHError | null>> {
    const stream = sessionStream(entry, sessionId);
    if (stream.error_events.length > 0) return Promise.resolve(success(stream.error_events.shift()!));
    const fatal = entry.reader_error ?? entry.fatal_error;
    if (fatal !== null) return Promise.resolve(failure(fatal));
    if (entry.reader_closed) return Promise.resolve(success(null));
    return new Promise((resolve) => { stream.error_waiters.push(resolve); });
}
