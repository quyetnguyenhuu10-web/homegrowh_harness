import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import type { FileLockError, LockedFile, NativeFileLockOptions } from "./types.js"
import { capture, failure, isFileLockError, object } from "./error.js"

/** Classification only: this operation never retries an acquisition. */
export function isFileLockContention(error: unknown, platform: string = process.platform): boolean {
  if (!isFileLockError(error) || error.source !== "file_lock" || error.operation !== "open" || error.type !== "system_error") return false
  return error.data.some(item => object(item) && (platform === "win32"
    ? item.api === "CreateFileW" && (item.code === 32 || item.code === 33)
    : platform === "linux" && item.api === "flock" && item.code === 11))
}

/** One client configuration, no process pool, repository policy, retry or timers. */
export function createNativeFileLockClient(options: NativeFileLockOptions) {
  const source = options?.source ?? "native_file_lock"
  const fault = (operation: string, type: string, message: string, data: unknown[] = [], causes: FileLockError[] = []) =>
    failure(source, operation, type, message, data, causes)
  if (!options || typeof options.executable !== "string" || !options.executable
    || options.args !== undefined && (!Array.isArray(options.args) || options.args.some(arg => typeof arg !== "string"))
    || typeof source !== "string" || !source)
    throw fault("configure", "validation_error", "An executable, string argv and nonempty diagnostic source are required")
  const executable = options.executable, args = [...(options.args ?? [])]
  return {
    async open(path: string): Promise<LockedFile> {
      if (typeof path !== "string" || !path || path.includes("\0")) throw fault("open", "validation_error", "A nonempty file path is required")
      let child: ReturnType<typeof spawn>
      try { child = spawn(executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }) }
      catch (cause) { throw capture(cause, source, "spawn", [{ path, executable }]) }
      const stdin = child.stdin!, stdout = child.stdout!, stderrStream = child.stderr!
      const lines = createInterface({ input: stdout, crlfDelay: Infinity })
      let stderr = "", failureState: FileLockError | null = null
      let waiter: { resolve(value: unknown): void; reject(error: unknown): void } | null = null
      let closing = false, closed = false
      let exitCode: number | null = null, exitSignal: string | null = null
      let closePromise: Promise<void> | null = null
      const fail = (error: FileLockError) => {
        failureState ??= error
        waiter?.reject(failureState); waiter = null
      }
      const nativeExitCauses = (): FileLockError[] => {
        try {
          const packet: unknown = JSON.parse(stderr)
          if (isFileLockError(packet)) return [packet]
          if (object(packet) && isFileLockError(packet.error)) return [packet.error]
        } catch { /* Non-JSON diagnostics are retained verbatim in process_exit data. */ }
        return []
      }
      child.on("error", cause => fail(capture(cause, source, "spawn", [{ path, executable }])))
      stdin.on("error", cause => fail(capture(cause, source, "write_input", [{ path }])))
      stdout.on("error", cause => fail(capture(cause, source, "read_output", [{ path }])))
      stderrStream.on("error", cause => fail(capture(cause, source, "read_stderr", [{ path }])))
      stderrStream.on("data", (chunk: Buffer | string) => { stderr += chunk.toString() })
      const exited = new Promise<void>(done => child.once("close", (code, signal) => {
        closed = true; exitCode = code; exitSignal = signal
        if (!closing || code !== 0 || signal !== null || waiter !== null)
          fail(fault("process_exit", "process_error", "Native file lock process exited", [{ path, code, signal, stderr }], nativeExitCauses()))
        done()
      }))
      lines.on("line", line => {
        try {
          const response: unknown = JSON.parse(line)
          if (!object(response) || Object.keys(response).length !== 2 || !("value" in response) || !("error" in response)
            || response.error !== null && (!isFileLockError(response.error) || response.value !== null))
            throw fault("read_output", "protocol_error", "Native reply violates value/error contract")
          if (!waiter) throw fault("read_output", "protocol_error", "Unsolicited native reply")
          const current = waiter; waiter = null
          if (response.error !== null) current.reject(response.error)
          else current.resolve(response.value)
        } catch (cause) {
          fail(fault("read_output", "protocol_error", "Invalid native file lock response", [{ path, line }],
            [capture(cause, source, "decode_reply")]))
        }
      })
      let tail: Promise<unknown> = Promise.resolve()
      const send = (operation: string, values: Record<string, string> = {}): Promise<unknown> => {
        if (closing && operation !== "close") return Promise.reject(fault(operation, "state_error", "File lock is closing or closed", [{ path }]))
        const next = tail.then(() => {
          if (failureState) throw failureState
          if (closed) throw fault(operation, "state_error", "Native file lock process is closed", [{ path }])
          return new Promise<unknown>((resolve, reject) => {
            waiter = { resolve, reject }
            try {
              stdin.write(`${JSON.stringify({ operation, ...values })}\n`, cause => {
                if (cause) fail(capture(cause, source, "write_input", [{ path }]))
              })
            } catch (cause) { fail(capture(cause, source, "write_input", [{ path }])) }
          })
        })
        tail = next.catch(() => {}) // Keep FIFO alive; each caller still receives its original rejection.
        return next
      }
      try { await send("open", { path }) }
      catch (cause) {
        closing = true; stdin.end(); await exited; lines.close()
        throw cause
      }
      return {
        async read() {
          const text = await send("read")
          if (typeof text !== "string") throw fault("read", "protocol_error", "Native read returned non-string value", [{ path, value: text }])
          return text
        },
        async write(text: string) {
          if (typeof text !== "string") throw fault("write", "validation_error", "File contents must be text", [{ path }])
          await send("write", { text })
        },
        async restore() { await send("restore") },
        async commit() { await send("commit") },
        close() {
          if (closePromise) return closePromise
          closing = true
          closePromise = (async () => {
            let operationFailure: unknown
            try { await send("close") } catch (cause) { operationFailure = cause }
            finally { stdin.end(); await exited; lines.close() }
            const exitFailure = exitCode !== 0 || exitSignal !== null ? failureState ?? fault("close", "process_error",
              "Native file lock process exited abnormally", [{ path, exitCode, exitSignal, stderr }]) : null
            if (operationFailure !== undefined && exitFailure && operationFailure !== exitFailure)
              throw fault("close", "dependency_error", "Closing the lock and its process both failed", [],
                [capture(operationFailure, source, "close"), exitFailure])
            if (operationFailure !== undefined) throw operationFailure
            if (exitFailure) throw exitFailure
          })()
          return closePromise
        },
      }
    },
  }
}
