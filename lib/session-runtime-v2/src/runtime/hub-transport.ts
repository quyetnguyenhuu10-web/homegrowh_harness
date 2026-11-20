import { spawn, type ChildProcess } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { decode as decodeCbor, encode as encodeCbor } from "cbor-x";
import { failure, lastHHErrorFromText, makeError, normalizeError, success } from "../error.shared_leaf.js";

// Only the Message Hub CLI envelope is decoded here. The Hub itself owns
// addresses, delivery, ACKs, queues and the platform transport. Session's
// existing CBOR command/event payload is carried unchanged.
import type { HHError, Result } from "../error.contract.js";

// Only the Message Hub CLI envelope is decoded here. The Hub itself owns
// addresses, delivery, ACKs, queues and the platform transport. Session's
// existing CBOR command/event payload is carried unchanged.
type Frame = {
    kind: number; operation: number; request_id: bigint; ok: boolean;
    address: string; handle: string; reply_address: string; message_id: string;
    status: string; timeout_ms: bigint; workers: number; payload: Buffer;
    error: HHError | null;
};
type Fields = Partial<Pick<Frame, "address" | "handle" | "reply_address" |
    "message_id" | "status" | "timeout_ms" | "workers" | "payload">>;

const maxFrame = 16 * 1024 * 1024;
const hubStartupDeadlineMs = 60_000;
// Session EventPort forwarding may briefly pause behind the receiver's ACK.
// The Session-owned Message Hub has a 30s delivery deadline; generic hubs
// keep their own configuration/defaults.
const sessionHubAckTimeoutMs = 30_000;

async function startupStep<T>(task: Promise<T>, phase: string, deadline: number): Promise<T> {
    const remaining = Math.max(1, deadline - Date.now());
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            task,
            new Promise<T>((_resolve, reject) => {
                timeout = setTimeout(() => reject(makeError("open_runtime", "timeout",
                    "Message Hub startup did not complete",
                    [{ phase, deadline_ms: hubStartupDeadlineMs }])), remaining);
            }),
        ]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}
const str = (value: string): Buffer => {
    const bytes = Buffer.from(value, "utf8");
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(bytes.length);
    return Buffer.concat([prefix, bytes]);
};
const blob = (value: Uint8Array): Buffer => {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(value.length);
    return Buffer.concat([prefix, Buffer.from(value)]);
};
function encodeFrame(request_id: bigint, operation: number, fields: Fields): Buffer {
    const header = Buffer.alloc(12);
    header.writeUInt8(1, 0); // binary protocol version
    header.writeUInt8(1, 1); // command frame
    header.writeUInt8(operation, 2);
    header.writeUInt8(1, 3);
    header.writeBigUInt64LE(request_id, 4);
    const limits = Buffer.alloc(12);
    limits.writeBigInt64LE(fields.timeout_ms ?? -1n, 0);
    limits.writeUInt32LE(fields.workers ?? 0, 8);
    const body = Buffer.concat([header,
        str(fields.address ?? ""), str(fields.handle ?? ""),
        str(fields.reply_address ?? ""), str(fields.message_id ?? ""),
        str(fields.status ?? ""), limits, blob(fields.payload ?? Buffer.alloc(0)),
        Buffer.from([0])]);
    if (body.length > maxFrame) throw makeError("hub_encode", "protocol_error", "Message Hub frame exceeds 16 MiB");
    return blob(body);
}

class FrameReader {
    offset = 0;
    constructor(readonly data: Buffer) {}
    take(count: number): Buffer {
        if (count > this.data.length - this.offset)
            throw new Error("Truncated Message Hub binary frame");
        const result = this.data.subarray(this.offset, this.offset + count);
        this.offset += count;
        return result;
    }
    u8(): number { return this.take(1).readUInt8(0); }
    u32(): number { return this.take(4).readUInt32LE(0); }
    u64(): bigint { return this.take(8).readBigUInt64LE(0); }
    i64(): bigint { return this.take(8).readBigInt64LE(0); }
    blob(): Buffer { return this.take(this.u32()); }
    string(): string { return this.blob().toString("utf8"); }
    value(depth = 0): unknown {
        if (depth > 32) throw new Error("Message Hub diagnostic depth exceeded");
        switch (this.u8()) {
            case 0: return null;
            case 1: return this.string();
            case 2: {
                const value = this.i64();
                return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
                    ? Number(value) : value.toString();
            }
            case 3: return this.u8() !== 0;
            case 4: return this.take(8).readDoubleLE(0);
            case 5: return this.blob();
            case 6: {
                const count = this.u32();
                if (count > 4096) throw new Error("Message Hub diagnostic array too large");
                return Array.from({ length: count }, () => this.value(depth + 1));
            }
            case 7: {
                const count = this.u32();
                if (count > 4096) throw new Error("Message Hub diagnostic object too large");
                const object: Record<string, unknown> = {};
                for (let i = 0; i < count; i++) {
                    const key = this.string();
                    Object.defineProperty(object, key, { value: this.value(depth + 1),
                        enumerable: true, configurable: true, writable: true });
                }
                return object;
            }
            default: throw new Error("Unknown Message Hub diagnostic type");
        }
    }
    error(depth = 0): HHError {
        if (depth > 16) throw new Error("Message Hub error depth exceeded");
        const source = this.string(), operation = this.string(),
            type = this.string(), message = this.string();
        const count = this.u32();
        if (count > 4096) throw new Error("Too many Message Hub error diagnostics");
        const data: unknown[] = [];
        for (let i = 0; i < count; i++) data.push(this.value());
        const causeCount = this.u32();
        if (causeCount > 4096) throw new Error("Too many Message Hub error causes");
        const causes: HHError[] = [];
        for (let i = 0; i < causeCount; i++) causes.push(this.error(depth + 1));
        return { source, operation, type, message, data, causes };
    }
}
function decodeFrame(buffer: Buffer): Frame {
    const r = new FrameReader(buffer);
    if (r.u8() !== 1) throw new Error("Unsupported Message Hub frame version");
    const kind = r.u8(), operation = r.u8(), ok = r.u8() === 1,
        request_id = r.u64(), address = r.string(), handle = r.string(),
        reply_address = r.string(), message_id = r.string(), status = r.string(),
        timeout_ms = r.i64(), workers = r.u32(), payload = r.blob();
    const hasError = r.u8();
    const error = hasError === 1 ? r.error() : null;
    if (hasError > 1 || r.offset !== buffer.length) throw new Error("Invalid Message Hub frame");
    return { kind, operation, ok, request_id, address, handle, reply_address,
        message_id, status, timeout_ms, workers, payload, error };
}

class BinaryProcess {
    readonly child: ChildProcess;
    readonly ready: Promise<Frame>;
    #onReady!: (frame: Frame) => void;
    #readyFail!: (reason: unknown) => void;
    #pending = new Map<bigint, { resolve: (frame: Frame) => void; reject: (error: unknown) => void }>();
    #next = 1n;
    #buffer = Buffer.alloc(0);
    #stderr = "";
    #closed = false;
    constructor(path: string, args: string[]) {
        this.child = spawn(path, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        this.ready = new Promise<Frame>((resolve, reject) => {
            this.#onReady = resolve;
            this.#readyFail = reject;
        });
        this.child.stderr?.on("data", (data: Buffer | string) => {
            this.#stderr = (this.#stderr + data.toString()).slice(-16384);
        });
        this.child.stdout?.on("data", (data: Buffer) => {
            try {
                this.#buffer = Buffer.concat([this.#buffer, data]);
                while (this.#buffer.length >= 4) {
                    const size = this.#buffer.readUInt32LE(0);
                    if (size === 0 || size > maxFrame)
                        throw new Error("Invalid Message Hub stdio frame length");
                    if (this.#buffer.length < size + 4) break;
                    const frame = decodeFrame(this.#buffer.subarray(4, size + 4));
                    this.#buffer = this.#buffer.subarray(size + 4);
                    if (frame.kind === 5) this.#onReady(frame);
                    else {
                        const pending = this.#pending.get(frame.request_id);
                        if (!pending) throw new Error("Unexpected Message Hub request_id");
                        this.#pending.delete(frame.request_id);
                        pending.resolve(frame);
                    }
                }
            } catch (error) { this.#fail(error); }
        });
        this.child.on("error", (error) => this.#fail(error));
        this.child.on("close", (code, signal) => {
            const stderr = this.#stderr.trim();
            const cause = lastHHErrorFromText(stderr);
            this.#fail(makeError("message_hub_process", "process_error",
                "Message Hub executable exited", [{ path, arguments: args,
                    exit_code: code, signal, ...(stderr ? { stderr } : {}) }],
                cause === null ? [] : [cause]));
        });
    }
    #fail(reason: unknown): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#readyFail(reason);
        for (const pending of this.#pending.values()) pending.reject(reason);
        this.#pending.clear();
        this.child.kill();
    }
    async command(operation: number, fields: Fields = {}): Promise<Frame> {
        if (this.#closed) throw new Error("Message Hub client is closed");
        const request = this.#next++;
        const bytes = encodeFrame(request, operation, fields);
        const result = new Promise<Frame>((resolve, reject) => {
            this.#pending.set(request, { resolve, reject });
        });
        this.child.stdin?.write(bytes, (error) => {
            if (error) this.#fail(error);
        });
        const frame = await result;
        if (!frame.ok) throw frame.error ?? makeError("hub_command", "protocol_error", "Message Hub command failed");
        return frame;
    }
    stop(): void {
        if (this.#closed) return;
        this.#fail(new Error("Message Hub transport closed"));
    }
}

// The executable and the native Session share this endpoint; all addresses
// are derived from its unique UUID. There is no Session-specific routing in
// the Hub, only names that belong to their registered clients.
export class HubConnection {
    #closed = false;
    #receipts = new Map<string, string>();
    #receiptWaiters = new Map<string, (status: string) => void>();
    constructor(private readonly client: BinaryProcess, private readonly handle: string,
                private readonly commands: string, private readonly events: string) {}
    async send(value: unknown): Promise<Result<void>> {
        try {
            if (this.#closed) return failure(makeError("send", "closed", "Session transport is closed"));
            // Transport receipts go to the address already owned by this client.
            // They are not Session command_finished / command_failed events.
            await this.client.command(2, { address: this.commands,
                reply_address: this.events, payload: Buffer.from(encodeCbor(value)) });
            return success(undefined);
        } catch (error) { return failure(normalizeError(error, "send", "dependency_error")); }
    }
    async receive(): Promise<Result<unknown>> {
        for (;;) {
            if (this.#closed) return success(null);
            try {
                const frame = await this.client.command(5, { handle: this.handle });
                if (frame.kind === 3) return success(decodeCbor(frame.payload));
                if (frame.kind === 4) {
                    if (!frame.message_id || !["accepted", "delivered", "failed", "unconfirmed"].includes(frame.status))
                        return failure(makeError("hub_receipt", "protocol_error",
                            "Message Hub returned an invalid delivery receipt",
                            [{ message_id: frame.message_id, status: frame.status }]));
                    this.#receipts.set(frame.message_id, frame.status);
                    // Receipts are transport diagnostics, not conversation history.
                    // Keep recent IDs for early-arriving shutdown receipts only.
                    if (this.#receipts.size > 1024)
                        this.#receipts.delete(this.#receipts.keys().next().value!);
                    this.#receiptWaiters.get(frame.message_id)?.(frame.status);
                    if (frame.status === "failed" || frame.status === "unconfirmed")
                        return failure(makeError("hub_delivery", "dependency_error",
                            "Session command transport delivery was not confirmed",
                            [{ message_id: frame.message_id, delivery_status: frame.status,
                                address: this.commands }]));
                    continue;
                }
                return failure(makeError("hub_receive", "protocol_error",
                    "Message Hub returned an unexpected frame type", [{ kind: frame.kind }]));
            } catch (error) {
                if (this.#closed) return success(null);
                if (typeof error === "object" && error !== null && "type" in error && error.type === "timeout")
                    continue;
                return failure(normalizeError(error, "receive", "dependency_error"));
            }
        }
    }
    async shutdown(): Promise<Result<void>> {
        // Empty application payload is a transport-close sentinel, not a
        // Session command. The native runtime then runs its existing cleanup.
        try {
            const frame = await this.client.command(2, { address: this.commands,
                reply_address: this.events, payload: Buffer.alloc(0) });
            const messageId = frame.message_id;
            let status = this.#receipts.get(messageId);
            if (status !== "delivered" && status !== "failed" && status !== "unconfirmed") {
                status = await new Promise<string>((resolve) => {
                    const timeout = setTimeout(() => {
                        this.#receiptWaiters.delete(messageId);
                        resolve("timeout");
                    }, 6000);
                    this.#receiptWaiters.set(messageId, (received) => {
                        if (received === "accepted") return;
                        clearTimeout(timeout);
                        this.#receiptWaiters.delete(messageId);
                        resolve(received);
                    });
                    // The receipt may have arrived between checking the map
                    // and installing the waiter.
                    const latest = this.#receipts.get(messageId);
                    if (latest !== undefined && latest !== "accepted")
                        this.#receiptWaiters.get(messageId)?.(latest);
                });
            }
            if (status !== "delivered")
                return failure(makeError("close_runtime", "dependency_error",
                    "Session runtime did not acknowledge shutdown transport message",
                    [{ message_id: messageId, delivery_status: status }]));
            return success(undefined);
        } catch (error) { return failure(normalizeError(error, "close_runtime", "dependency_error")); }
    }
    closeTransport(): Result<void> {
        this.#closed = true;
        for (const waiter of this.#receiptWaiters.values()) waiter("closed");
        this.#receiptWaiters.clear();
        this.client.stop();
        return success(undefined);
    }
    destroyTransport(): Result<void> { return this.closeTransport(); }
}

export class HubServer {
    #accepted = false;
    private constructor(private readonly server: BinaryProcess,
                        private readonly client: BinaryProcess,
                        private readonly handle: string, private readonly commands: string) {}
    static async open(name: string, path: string, argumentsBefore: readonly string[]): Promise<Result<HubServer>> {
        let server: BinaryProcess | undefined, client: BinaryProcess | undefined;
        try {
            const deadline = Date.now() + hubStartupDeadlineMs;
            // The Message Hub is a sibling command of the single-file native
            // executable. Do not infer the binary layout solely from the
            // Session argv: invalid Session args must still reach the native
            // dispatcher and report its original error.
            const multicall = argumentsBefore.includes("session_runtime_v2")
                || basename(path).toLowerCase() === "homegrowth_harness.exe";
            const extension = process.platform === "win32" ? ".exe" : "";
            const serverPath = multicall ? path : join(dirname(path), `message_hub_server${extension}`);
            const clientPath = multicall ? path : join(dirname(path), `message_hub_client${extension}`);
            const hubLimits = ["3", "1024", "1024", String(sessionHubAckTimeoutMs)];
            const serverArgs = multicall
                ? ["--", "message_hub_server", name, ...hubLimits]
                : [name, ...hubLimits];
            const clientArgs = multicall ? ["--", "message_hub_client", name] : [name];
            server = new BinaryProcess(serverPath, serverArgs);
            const ready = await startupStep(server.ready, "hub_server_ready", deadline);
            if (!ready.ok) throw ready.error ?? new Error("Message Hub server did not start");
            client = new BinaryProcess(clientPath, clientArgs);
            const connected = await startupStep(client.ready, "hub_client_ready", deadline);
            if (!connected.ok) throw connected.error ?? new Error("Message Hub client did not connect");
            const identity = name.split("hh-session-runtime-").at(-1)!;
            const events = "session." + identity + ".events";
            const registration = await startupStep(client.command(1, { address: events }),
                "hub_address_registration", deadline);
            return success(new HubServer(server, client, registration.handle,
                "session." + identity + ".commands"));
        } catch (error) {
            client?.stop();
            server?.stop();
            return failure(normalizeError(error, "open_runtime", "dependency_error"));
        }
    }
    async accept(): Promise<Result<HubConnection>> {
        if (this.#accepted) return failure(makeError("accept", "state_error", "Session transport already accepted"));
        this.#accepted = true;
        return success(new HubConnection(this.client, this.handle, this.commands,
            this.commands.replace(/\.commands$/, ".events")));
    }
    async close(): Promise<Result<void>> {
        this.client.stop();
        this.server.stop();
        return success(undefined);
    }
}
