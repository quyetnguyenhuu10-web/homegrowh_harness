import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { resolve } from "node:path"

import { normalize_error, type HHError } from "../../../../package/error_contract/error.mjs"

export type LockedFile = {
  read(): Promise<string>
  write(text: string): Promise<void>
  restore(): Promise<void>
  commit(): Promise<void>
  close(): Promise<void>
}

const FILE_LOCK_EXECUTABLE = resolve(
  import.meta.dir,
  `../../../../executable/homegrowth_harness${process.platform === "win32" ? ".exe" : ""}`,
)
const FILE_LOCK_ARGUMENTS = ["--", "file_lock"]

function transportError(operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): HHError {
  return { source: "cli_file_lock", operation, type, message, data, causes }
}

function isHHError(value: unknown): value is HHError {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const error = value as Record<string, unknown>
  return Object.keys(error).length === 6
    && ["source", "operation", "type", "message"].every((key) => typeof error[key] === "string")
    && Array.isArray(error.data) && Array.isArray(error.causes)
    && error.causes.every(isHHError)
}

/** Only OS-reported competing locks qualify; permissions and other I/O errors never retry. */
export function isFileLockContention(error: unknown): boolean {
  if (!isHHError(error) || error.source !== "file_lock" || error.operation !== "open"
    || error.type !== "system_error") return false
  return error.data.some((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false
    const data = item as Record<string, unknown>
    if (process.platform === "win32") return data.api === "CreateFileW" && (data.code === 32 || data.code === 33)
    if (process.platform === "linux") return data.api === "flock" && data.code === 11
    return false
  })
}

/** The native process owns one kernel file handle for the full lifetime of this object. */
export async function lockFile(path: string): Promise<LockedFile> {
  const child = spawn(FILE_LOCK_EXECUTABLE, FILE_LOCK_ARGUMENTS, {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let stderr = ""
  let waiter: { resolve(value: unknown): void; reject(error: unknown): void } | null = null
  let failure: HHError | null = null
  let closing = false
  let exitCode: number | null = null
  let exitSignal: NodeJS.Signals | null = null

  const fail = (error: HHError) => {
    if (failure !== null) return
    failure = error
    waiter?.reject(error)
    waiter = null
  }
  const processFailure = (operation: string, cause: unknown) =>
    normalize_error(cause, { source: "cli_file_lock", operation, data: [{ path }] })

  const nativeExitCauses = (): HHError[] => {
    try {
      const packet: unknown = JSON.parse(stderr)
      if (isHHError(packet)) return [packet]
      if (typeof packet === "object" && packet !== null && "error" in packet
        && isHHError(packet.error)) return [packet.error]
    } catch { /* Non-JSON diagnostics are retained in process_exit data. */ }
    return []
  }

  child.on("error", (cause) => fail(processFailure("spawn", cause)))
  child.stdin.on("error", (cause) => fail(processFailure("write_input", cause)))
  child.stdout.on("error", (cause) => fail(processFailure("read_output", cause)))
  child.stderr.on("error", (cause) => fail(processFailure("read_stderr", cause)))
  child.stderr.on("data", (chunk: Buffer | string) => { stderr += chunk.toString() })

  const exited = new Promise<void>((done) => child.once("close", (code, signal) => {
    exitCode = code
    exitSignal = signal
    if (!closing || code !== 0 || signal !== null || waiter !== null) {
      fail(transportError("process_exit", "process_error", "Native file lock process exited", [
        { path, code, signal, stderr },
      ], nativeExitCauses()))
    }
    done()
  }))

  lines.on("line", (line) => {
    try {
      const response: unknown = JSON.parse(line)
      if (typeof response !== "object" || response === null || Array.isArray(response)) {
        throw transportError("read_output", "protocol_error", "Native reply must be an object")
      }
      const fields = response as Record<string, unknown>
      if (Object.keys(fields).length !== 2 || !("value" in fields) || !("error" in fields)
        || (fields.error !== null && !isHHError(fields.error))
        || (fields.error !== null && fields.value !== null)) {
        throw transportError("read_output", "protocol_error", "Native reply violates value/error contract")
      }
      if (waiter === null) throw transportError("read_output", "protocol_error", "Unsolicited native reply")
      const current = waiter
      waiter = null
      if (fields.error !== null) current.reject(fields.error)
      else current.resolve(fields.value)
    } catch (cause) {
      fail(transportError("read_output", "protocol_error", "Invalid native file lock response", [
        { path, line },
      ], [normalize_error(cause, { source: "cli_file_lock", operation: "decode_reply" })]))
    }
  })

  let tail: Promise<unknown> = Promise.resolve()
  function send(operation: string, values: Record<string, string> = {}): Promise<unknown> {
    const next = tail.then(() => {
      if (failure !== null) throw failure
      return new Promise<unknown>((resolve, reject) => {
        waiter = { resolve, reject }
        try {
          child.stdin.write(`${JSON.stringify({ operation, ...values })}\n`)
        } catch (cause) {
          fail(processFailure("write_input", cause))
        }
      })
    })
    tail = next.catch(() => {})
    return next
  }

  try {
    await send("open", { path })
  } catch (cause) {
    closing = true
    child.stdin.end()
    await exited
    lines.close()
    throw cause
  }

  let closed: Promise<void> | null = null
  return {
    async read() {
      const text = await send("read")
      if (typeof text !== "string") throw transportError("read", "protocol_error", "Native read returned non-string value")
      return text
    },
    async write(text: string) { await send("write", { text }) },
    async restore() { await send("restore") },
    async commit() { await send("commit") },
    close() {
      return closed ??= (async () => {
        closing = true
        try {
          await send("close")
        } finally {
          child.stdin.end()
          await exited
          lines.close()
        }
        if (exitCode !== 0 || exitSignal !== null) {
          throw failure ?? transportError("close", "process_error", "Native file lock process exited abnormally", [
            { path, exitCode, exitSignal, stderr },
          ])
        }
      })()
    },
  }
}
