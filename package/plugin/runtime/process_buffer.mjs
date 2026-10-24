import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Host-owned transport for a single extension process. The Host supplies the
 * worker entry and optional argv, retains the returned buffer, and closes it
 * when the extension is unloaded or the Host shuts down.
 *
 * Request/reply correlation uses monotonic IDs and V8 advanced serialization.
 * No request timeout is imposed; the Host can explicitly close the buffer.
 */
export function createProcessBuffer(workerUrl, { args = [] } = {}) {
  if (!Array.isArray(args) || args.some(value => typeof value !== "string"))
    throw new TypeError("Extension process arguments must be an array of strings");
  const workerPath = fileURLToPath(workerUrl);
  const workerArgs = [...args];
  let child = null;
  let sequence = 0;
  let isClosed = false;
  let closePromise = null;
  const pending = new Map();
  // Includes processes whose IPC channel has already disconnected but whose
  // OS process has not yet been reaped.
  const active = new Map();

  const closedError = () => new Error("Extension process buffer is closed");
  const rejectAll = reason => {
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
  };
  const unrefWhenIdle = worker => {
    if (pending.size === 0) {
      worker.channel?.unref?.();
      worker.unref();
    }
  };
  const stop = worker => {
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
  const start = () => {
    if (isClosed) throw closedError();
    if (child?.connected) return child;
    const worker = fork(workerPath, workerArgs, {
      // Electron's executable is also a Node runtime in this mode.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      // Avoid propagating --test, --input-type or inspector options.
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    });
    child = worker;
    let processClosed;
    const exited = new Promise(resolve => { processClosed = resolve; });
    active.set(worker, exited);
    const finished = () => {
      if (!active.has(worker)) return;
      active.delete(worker);
      processClosed();
    };
    // Idle transports must not pin ordinary Node/Bun test or CLI lifetimes.
    worker.unref();
    worker.channel?.unref?.();
    const failCurrent = reason => {
      if (child !== worker) return;
      child = null;
      rejectAll(reason);
    };
    worker.on("message", message => {
      if (!message || message.kind !== "extension.reply" ||
          !Number.isSafeInteger(message.id)) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok === true) entry.resolve(message.value);
      else {
        const issue = message.error && typeof message.error === "object" ? message.error : {};
        const error = new Error(String(issue.message ?? "Extension worker failed"));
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
    })).then(() => {});
    return closePromise;
  };

  return {
    get pid() { return child?.pid ?? null; },
    get closed() { return isClosed; },
    invoke({ api, input = {} } = {}) {
      if (isClosed) return Promise.reject(closedError());
      if (!Number.isSafeInteger(api) || input === null || typeof input !== "object" ||
          Array.isArray(input))
        return Promise.reject(new TypeError("Invalid extension process request"));
      let worker;
      try { worker = start(); }
      catch (cause) { return Promise.reject(cause); }
      const id = ++sequence;
      return new Promise((resolve, reject) => {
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
export function serveProcessBuffer(plugin, { serial = false } = {}) {
  if (typeof process.send !== "function")
    throw new Error("An extension worker must run with an IPC channel");
  let queue = Promise.resolve();
  const execute = async message => {
    if (!message || message.kind !== "extension.request" ||
        !Number.isSafeInteger(message.id) || !Number.isSafeInteger(message.api) ||
        typeof message.input !== "object" || message.input === null ||
        Array.isArray(message.input)) return;
    try {
      const value = await plugin.invoke({ api: message.api, input: message.input });
      if (process.connected) process.send({ kind: "extension.reply", id: message.id, ok: true, value });
    } catch (cause) {
      const error = cause && typeof cause === "object" &&
        ["source", "operation", "type", "message", "data", "causes"].every(key => key in cause)
        ? cause : { message: cause instanceof Error ? cause.message : String(cause) };
      if (process.connected) process.send({ kind: "extension.reply", id: message.id, ok: false, error });
    }
  };
  process.on("message", message => {
    if (serial) queue = queue.then(() => execute(message), () => execute(message));
    else void execute(message);
  });
  // No child can outlive its owning Host even if it holds HTTP/OAuth listeners.
  process.on("disconnect", () => process.exit(0));
}
