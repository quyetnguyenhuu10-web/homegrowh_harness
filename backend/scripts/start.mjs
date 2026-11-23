import { readFile } from "node:fs/promises"
import { fstatSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { normalize_error } from "@hh/error-contract"
import { openRootBackend, readRootConfig } from "../dist/root.mjs"

const error = (operation, message, data = []) =>
  ({ source: "root", operation, type: "configuration_error", message, data, causes: [] })

async function main() {
  const token = process.env.HH_ROOT_API_TOKEN || undefined
  delete process.env.HH_ROOT_API_TOKEN
  const host = process.env.HH_ROOT_API_HOST ?? "127.0.0.1"
  const port = Number(process.env.HH_ROOT_API_PORT ?? "8080")
  const certificatePath = process.env.HH_ROOT_TLS_CERT
  const keyPath = process.env.HH_ROOT_TLS_KEY
  if ((certificatePath === undefined) !== (keyPath === undefined))
    throw error("configuration", "Root TLS requires both the certificate and key")
  const tls = certificatePath && keyPath
    ? { cert: await readFile(certificatePath), key: await readFile(keyPath) } : undefined
  const root = process.env.HH_ROOT_INSTALLATION ?? fileURLToPath(new URL("../..", import.meta.url))
  const config = await readRootConfig({ root,
    databaseRoot: process.env.HH_ROOT_DATABASE,
    runtimePath: process.env.HH_ROOT_NATIVE_CONFIG,
  }, { error, object: value =>
      typeof value === "object" && value !== null && !Array.isArray(value) })
  if (process.env.HH_ROOT_PROTOCOL_PATH) config.protocolPath = process.env.HH_ROOT_PROTOCOL_PATH
  const service = await openRootBackend(config, { token, host, port, tls })
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void service.close().catch(report)
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  // A supervised process with a pipe exits when its owner closes stdin.
  // Terminals and intentionally detached services use normal OS signals.
  let parentPipe = false
  try {
    const input = fstatSync(0)
    // Windows anonymous pipes report false for isFIFO(); NUL/console handles
    // are character devices, so both cases can be distinguished without env.
    parentPipe = input.isFIFO() || !(input.isCharacterDevice()
      || input.isFile() || input.isSocket())
  } catch { /* No stdin handle. */ }
  if (parentPipe) {
    process.stdin.once("end", stop)
    process.stdin.resume()
  }
}

function report(cause) {
  process.stderr.write(JSON.stringify(normalize_error(cause, { source: "root", operation: "service" })) + "\n")
  process.exitCode = 1
}

void main().catch(report)
