import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface ProcessBufferRequest {
  api: number;
  input?: Record<string, unknown>;
}

export interface ProcessBuffer {
  readonly pid: number | null;
  readonly closed: boolean;
  invoke(request: ProcessBufferRequest): Promise<unknown>;
  close(): Promise<void>;
  shutdown(): Promise<void>;
}

type PendingCall = { resolve: (value: unknown) => void; reject: (cause: unknown) => void };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * Host-owned transport for a single extension process. The Host supplies the
 * worker entry and optional argv, retains the returned buffer, and closes it
 * when the extension is unloaded or the Host shuts down.
 *
 * Request/reply correlation uses monotonic IDs and V8 advanced serialization.
 * No request timeout is imposed; the Host can explicitly close the buffer.
 */
export function createProcessBuffer(workerUrl: URL | string, { args = [], executable, electron = false }: {
  args?: string[]; executable?: string; electron?: boolean
} = {}): ProcessBuffer {
  if (!Array.isArray(args) || args.some(value => typeof value !== "string"))
    throw new TypeError("Extension process arguments must be an array of strings");
  if (executable !== undefined && (typeof executable !== "string" || executable.length === 0))
    throw new TypeError("Extension process executable must be a nonempty path");
  if (electron && !executable)
    throw new TypeError("Electron extension requires an explicit executable path");
  const workerPath = fileURLToPath(workerUrl);
  const workerArgs = [...args];
  let child: ChildProcess | null = null;
  let sequence = 0;
  let isClosed = false;
  let closePromise: Promise<void> | null = null;
  const pending = new Map<number, PendingCall>();
  // Includes processes whose IPC channel has already disconnected but whose
  // OS process has not yet been reaped.
  const active = new Map<ChildProcess, Promise<void>>();

  const closedError = () => new Error("Extension process buffer is closed");
  const rejectAll = (reason: unknown) => {
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
  };
  const unrefWhenIdle = (worker: ChildProcess) => {
    if (pending.size === 0) {
      worker.channel?.unref?.();
      worker.unref();
    }
  };
  const stop = (worker: ChildProcess) => {
    // Disconnect notifies serveProcessBuffer's parent-loss handler. A kill
    // immediately follows so synchronous or blocked workers cannot survive
    // Host teardown. Neither step relies on an arbitrary timeout.
    if (worker.connected) {
      try { worker.disconnect(); } catch { /* The OS process is killed below. */ }
    }
    if (worker.exitCode === null && worker.signalCode === null) {
      try { worker.kill(); } catch { /* Reap the error/close event below. */ }
    }
  };
  const start = (): ChildProcess => {
    if (isClosed) throw closedError();
    if (child?.connected) return child;
    const env = { ...process.env };
    if (electron) delete env.ELECTRON_RUN_AS_NODE;
    else env.ELECTRON_RUN_AS_NODE = "1";
    const options = { env, serialization: "advanced" as const,
      stdio: ["ignore", "ignore", "inherit", "ipc"] as ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true };
    // A single spawn path preserves the explicit executable and Node IPC
    // advanced serialization for both ordinary workers and Electron mains.
    // Unlike Electron's patched fork, it honors the selected Node/Electron mode.
    const worker = spawn(executable ?? process.execPath, [workerPath, ...workerArgs], options);
    child = worker;
    let processClosed!: () => void;
    const exited = new Promise<void>(resolve => { processClosed = resolve; });
    active.set(worker, exited);
    const finished = () => {
      if (!active.has(worker)) return;
      active.delete(worker);
      processClosed();
    };
    // Idle transports must not pin ordinary Node/Bun test or CLI lifetimes.
    worker.unref();
    worker.channel?.unref?.();
    const failCurrent = (reason: unknown) => {
      if (child !== worker) return;
      child = null;
      rejectAll(reason);
    };
    worker.on("message", message => {
      const packet = record(message) ? message : null;
      if (!packet || packet.kind !== "extension.reply" ||
          !safeInteger(packet.id)) return;
      const id = packet.id;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (packet.ok === true) entry.resolve(packet.value);
      else {
        const issue = record(packet.error) ? packet.error : {};
        const error = new Error(typeof issue.message === "string"
          ? issue.message : "Extension worker failed");
        Object.assign(error, issue);
        entry.reject(error);
      }
      unrefWhenIdle(worker);
    });
    worker.on("error", cause => {
      failCurrent(cause);
      stop(worker);
    });
    worker.on("exit", (code, signal) => {
      failCurrent(new Error(`Extension process exited (${signal ?? code})`));
      finished();
    });
    worker.on("disconnect", () => {
      failCurrent(new Error("Extension process disconnected"));
      if (!isClosed) stop(worker);
    });
    // A spawn failure may emit error/close without exit. Both exit and close
    // prove the OS child is gone, so either event can finish Host shutdown.
    worker.on("close", (code, signal) => {
      failCurrent(new Error(`Extension process exited (${signal ?? code})`));
      finished();
    });
    return worker;
  };

  const close = () => {
    if (closePromise) return closePromise;
    isClosed = true; // Prevent any concurrent invoke from creating a new child.
    rejectAll(closedError());
    const processes = [...active.entries()];
    closePromise = Promise.all(processes.map(([worker, exited]) => {
      // Keep the parent's event loop alive until each OS child is reaped.
      worker.ref();
      worker.channel?.ref?.();
      stop(worker);
      return exited;
    })).then(() => undefined);
    return closePromise;
  };

  return {
    get pid() { return child?.pid ?? null; },
    get closed() { return isClosed; },
    invoke(request: ProcessBufferRequest) {
      if (isClosed) return Promise.reject(closedError());
      if (!record(request) || !safeInteger(request.api) ||
          (request.input !== undefined && !record(request.input)))
        return Promise.reject(new TypeError("Invalid extension process request"));
      const api = request.api;
      const input = request.input ?? {};
      let worker;
      try { worker = start(); }
      catch (cause) { return Promise.reject(cause); }
      const id = ++sequence;
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.ref();
        worker.channel?.ref?.();
        try {
          worker.send({ kind: "extension.request", id, api, input }, cause => {
            if (cause) {
              const entry = pending.get(id);
              if (entry) { pending.delete(id); entry.reject(cause); }
            }
            unrefWhenIdle(worker);
          });
        } catch (cause) {
          pending.delete(id);
          reject(cause);
          unrefWhenIdle(worker);
        }
      });
    },
    close,
    shutdown: close,
  };
}

/** Extension-process half. Only the Host-owned child imports the backend. */
export function serveProcessBuffer(plugin: {
  invoke(request: ProcessBufferRequest): unknown
}, { serial = false }: { serial?: boolean } = {}): void {
  if (typeof process.send !== "function")
    throw new Error("An extension worker must run with an IPC channel");
  let queue = Promise.resolve();
  const execute = async (message: unknown) => {
    const packet = record(message) ? message : null;
    if (!packet || packet.kind !== "extension.request" ||
        !safeInteger(packet.id) || !safeInteger(packet.api) ||
        !record(packet.input)) return;
    try {
      const value = await plugin.invoke({ api: packet.api, input: packet.input });
      if (process.connected) process.send?.({ kind: "extension.reply", id: packet.id, ok: true, value });
    } catch (cause) {
      const error = cause && typeof cause === "object" &&
        ["source", "operation", "type", "message", "data", "causes"].every(key => key in cause)
        ? cause : { message: cause instanceof Error ? cause.message : String(cause) };
      if (process.connected) process.send?.({ kind: "extension.reply", id: packet.id, ok: false, error });
    }
  };
  process.on("message", message => {
    if (serial) queue = queue.then(() => execute(message), () => execute(message));
    else void execute(message);
  });
  // No child can outlive its owning Host even if it holds HTTP/OAuth listeners.
  process.on("disconnect", () => process.exit(0));
}
