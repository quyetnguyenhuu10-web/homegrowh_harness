import { spawn } from "node:child_process"
import { dirname, isAbsolute, resolve } from "node:path"
import { readFile } from "node:fs/promises"

import { PluginRegistry, type HHError, type PluginHandle } from "@hh/plugin-loader"

export type CredentialProvider = {
  id: string
  provider: string
  credential_signature: string
  model_ids: string[]
}

export type ResolvedCredential = {
  credential_signature: string
  event: HHError
}

export type CredentialApi = {
  listProviders(): Promise<CredentialProvider[]>
  confirm(providerId: string, apiKey: Buffer): Promise<ResolvedCredential>
  setErrorHandler(handler: (error: unknown) => void): void
}

type ModelSummary = {
  provider: string
  model_id: string
  name: string
  credential_signature: string
}

const SESSION_MANIFEST = resolve(import.meta.dir, "../../../../plugins/session-api/plugin.json")
const RUNTIME_CONFIG = resolve(import.meta.dir, "../../../../configs/runtime.toml")

function credentialError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return { source: "cli_credential", operation, type, message, data, causes: [] }
}

function fail(error: HHError): never {
  throw error
}

async function value<T>(result: Awaited<ReturnType<PluginHandle["call"]>>): Promise<T> {
  if (result.error !== null) return fail(result.error)
  const pluginResult = result.value as { value: T | null; error: HHError | null }
  if (pluginResult.error !== null) return fail(pluginResult.error)
  return pluginResult.value as T
}

function providerName(signature: string): string {
  const separator = signature.indexOf("/")
  return separator === -1 ? signature : signature.slice(0, separator)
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

function credentialRequest(signature: string, apiKey: Buffer): Buffer {
  const prefix = Buffer.from(
    `{"operation":"set","signature":${JSON.stringify(signature)},"value":"`,
    "utf8",
  )
  const encodedSecret = jsonStringBytes(apiKey)
  const suffix = Buffer.from('"}', "ascii")
  const request = Buffer.concat([prefix, encodedSecret, suffix])
  prefix.fill(0)
  encodedSecret.fill(0)
  suffix.fill(0)
  return request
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

function configuredPath(configFile: string, value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw credentialError("confirm", "configuration_error", `${field} must be a non-empty path`)
  }
  return isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
    ? value
    : resolve(dirname(configFile), value)
}

async function credentialExecutable(): Promise<string> {
  const source = Bun.TOML.parse(await readFile(RUNTIME_CONFIG, "utf8")) as Record<string, unknown>
  const runtime = source.runtime
  if (typeof runtime !== "object" || runtime === null || Array.isArray(runtime)) {
    throw credentialError("confirm", "configuration_error", "runtime must be a table")
  }
  const entry = (runtime as Record<string, unknown>).credential_executable
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw credentialError("confirm", "configuration_error", "runtime.credential_executable must be a table")
  }
  return configuredPath(
    RUNTIME_CONFIG,
    (entry as Record<string, unknown>).path,
    "runtime.credential_executable.path",
  )
}

async function resolveInProcess(apiKey: Buffer, credentialSignature: string): Promise<ResolvedCredential> {
  if (apiKey.byteLength === 0) {
    throw credentialError("confirm", "validation_error", "API key must be non-empty")
  }
  if (credentialSignature.length === 0) {
    throw credentialError("confirm", "validation_error", "credential_signature must be non-empty")
  }

  const executable = await credentialExecutable()
  return new Promise<ResolvedCredential>((resolveResult, rejectResult) => {
    const child = spawn(executable, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    let keyWiped = false

    const wipeKey = () => {
      if (keyWiped) return
      keyWiped = true
      apiKey.fill(0)
    }
    const finish = (operation: () => void) => {
      if (settled) return
      settled = true
      for (const chunk of stdout) chunk.fill(0)
      for (const chunk of stderr) chunk.fill(0)
      operation()
    }

    child.stdout.on("data", (chunk: Buffer | string) => stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    child.stderr.on("data", (chunk: Buffer | string) => stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    child.once("error", (error) => {
      wipeKey()
      finish(() => rejectResult(error))
    })
    child.stdin.once("error", (error) => {
      wipeKey()
      finish(() => rejectResult(error))
    })
    child.once("close", (code, signal) => {
      wipeKey()
      const output = Buffer.concat(stdout).toString("utf8")
      try {
        const parsed = JSON.parse(output) as { value: unknown; error: unknown; event?: unknown }
        if (parsed.value === null && isHHError(parsed.error)) {
          finish(() => rejectResult(parsed.error!))
          return
        }
        if (
          parsed.value !== true
          || parsed.error !== null
          || !isHHError(parsed.event)
          || parsed.event.source !== "secrets"
          || parsed.event.operation !== "set"
          || parsed.event.type !== "success"
        ) {
          finish(() => rejectResult(credentialError("confirm", "protocol_error", "Credential process returned an invalid result", [
            { exit_code: code, signal, credential_signature: credentialSignature },
          ])))
          return
        }
        const event = parsed.event
        finish(() => resolveResult({ credential_signature: credentialSignature, event }))
      } catch (error) {
        finish(() => rejectResult(credentialError("confirm", "protocol_error", "Credential process output could not be parsed", [
          { exit_code: code, signal, error: error instanceof Error ? error.message : String(error) },
        ])))
      }
    })

    try {
      const input = credentialRequest(credentialSignature, apiKey)
      child.stdin.end(input, () => {
        input.fill(0)
        wipeKey()
      })
    } catch (error) {
      wipeKey()
      finish(() => rejectResult(error))
      child.stdin.destroy()
    }
  })
}

export async function createCredentialApi(): Promise<CredentialApi> {
  const registry = new PluginRegistry()
  const loaded = await registry.load(SESSION_MANIFEST)
  if (loaded.error !== null) return fail(loaded.error)
  const session = loaded.value
  let errorHandler: ((error: unknown) => void) | null = null

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      errorHandler?.(error)
      throw error
    }
  }

  async function listProviders(): Promise<CredentialProvider[]> {
    const models = await value<ModelSummary[]>(await session.call("list_models", RUNTIME_CONFIG))
    const providers = new Map<string, CredentialProvider>()
    for (const model of models) {
      const existing = providers.get(model.credential_signature)
      if (existing) {
        if (!existing.model_ids.includes(model.model_id)) existing.model_ids.push(model.model_id)
        continue
      }
      providers.set(model.credential_signature, {
        id: model.credential_signature,
        provider: providerName(model.credential_signature),
        credential_signature: model.credential_signature,
        model_ids: [model.model_id],
      })
    }
    return [...providers.values()]
  }

  return {
    async listProviders() {
      return run(listProviders)
    },
    async confirm(providerId, apiKey) {
      return run(async () => {
        try {
          const providers = await listProviders()
          const provider = providers.find((entry) => entry.id === providerId)
          if (!provider) {
            throw credentialError("confirm", "validation_error", "Credential provider was not found", [{ provider_id: providerId }])
          }
          return await resolveInProcess(apiKey, provider.credential_signature)
        } finally {
          apiKey.fill(0)
        }
      })
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}
