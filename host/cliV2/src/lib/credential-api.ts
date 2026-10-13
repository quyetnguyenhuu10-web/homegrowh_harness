import { spawn } from "node:child_process"
import { resolve } from "node:path"

import { is_hh_error, normalize_error, type HHError } from "@hh/plugin-loader"

export type CredentialApi = {
  set(credentialSignature: string, apiKey: Buffer): Promise<HHError>
}

const CREDENTIAL_EXECUTABLE = resolve(import.meta.dir, "../../../../executable/credential.exe")

function error(operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): HHError {
  return { source: "cli_credential", operation, type, message, data, causes }
}

function isHHError(value: unknown): value is HHError {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.source === "string"
    && typeof record.operation === "string"
    && typeof record.type === "string"
    && typeof record.message === "string"
    && Array.isArray(record.data)
    && Array.isArray(record.causes)
}

function jsonStringBytes(value: Buffer): Buffer {
  const chunks: Buffer[] = []
  let start = 0
  const flush = (end: number) => {
    if (end > start) chunks.push(Buffer.from(value.subarray(start, end)))
  }

  for (let index = 0; index < value.length; index += 1) {
    const byte = value[index]!
    let escaped: string | null = null
    if (byte === 0x22) escaped = "\\\""
    else if (byte === 0x5c) escaped = "\\\\"
    else if (byte === 0x08) escaped = "\\b"
    else if (byte === 0x0c) escaped = "\\f"
    else if (byte === 0x0a) escaped = "\\n"
    else if (byte === 0x0d) escaped = "\\r"
    else if (byte === 0x09) escaped = "\\t"
    else if (byte < 0x20) escaped = `\\u00${byte.toString(16).padStart(2, "0")}`
    if (escaped === null) continue
    flush(index)
    chunks.push(Buffer.from(escaped, "ascii"))
    start = index + 1
  }

  flush(value.length)
  const encoded = Buffer.concat(chunks)
  for (const chunk of chunks) chunk.fill(0)
  return encoded
}

function request(signature: string, apiKey: Buffer): Buffer {
  const prefix = Buffer.from(
    `{"operation":"set","signature":${JSON.stringify(signature)},"value":"`,
    "utf8",
  )
  const encodedSecret = jsonStringBytes(apiKey)
  const suffix = Buffer.from('"}', "ascii")
  const result = Buffer.concat([prefix, encodedSecret, suffix])
  prefix.fill(0)
  encodedSecret.fill(0)
  suffix.fill(0)
  return result
}

async function setCredential(
  executable: string,
  credentialSignature: string,
  apiKey: Buffer,
): Promise<HHError> {
  if (credentialSignature.length === 0) {
    apiKey.fill(0)
    return error("set", "validation_error", "credential_signature must be non-empty")
  }
  if (apiKey.byteLength === 0) {
    return error("set", "validation_error", "API key must be non-empty")
  }

  return new Promise<HHError>((done) => {
    const child = spawn(executable, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false

    const wipe = () => apiKey.fill(0)
    const finish = (result: HHError) => {
      if (settled) return
      settled = true
      wipe()
      for (const chunk of stdout) chunk.fill(0)
      for (const chunk of stderr) chunk.fill(0)
      done(result)
    }

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.once("error", (cause) => {
      finish(error("set", "process_error", "Credential process failed", [],
        [normalize_error(cause, { source: "cli_credential", operation: "spawn" })]))
    })
    child.stdin.once("error", (cause) => {
      finish(error("set", "process_error", "Credential request could not be sent", [],
        [normalize_error(cause, { source: "cli_credential", operation: "stdin" })]))
    })
    child.once("close", (code, signal) => {
      const output = Buffer.concat(stdout)
      try {
        const parsed = JSON.parse(output.toString("utf8")) as { value?: unknown; error?: unknown }
        output.fill(0)
        if (is_hh_error(parsed.error)) return finish(parsed.error)
        return finish(error("set", "protocol_error", "Credential process returned no HHError result", [
          { exit_code: code, signal },
        ]))
      } catch (cause) {
        output.fill(0)
        return finish(error("set", "protocol_error", "Credential process output could not be parsed", [
          { exit_code: code, signal },
        ], [normalize_error(cause, { source: "cli_credential", operation: "parse_result" })]))
      }
    })

    try {
      const input = request(credentialSignature, apiKey)
      child.stdin.end(input, () => {
        input.fill(0)
        wipe()
      })
    } catch (cause) {
      finish(error("set", "process_error", "Credential request could not be built or sent", [],
        [normalize_error(cause, { source: "cli_credential", operation: "build_request" })]))
      child.stdin.destroy()
    }
  })
}

export async function createCredentialApi(): Promise<CredentialApi> {
  return {
    set(credentialSignature, apiKey) {
      return setCredential(CREDENTIAL_EXECUTABLE, credentialSignature, apiKey)
    },
  }
}
