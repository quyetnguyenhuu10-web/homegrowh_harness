import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"

/** Local, server-owned launch policy; NEVER pass user JSON to this port. */
export type BackendSpawnSpec = Readonly<{
  /** Trusted repository/installation root, containing backend/dist/main.mjs. */
  root: string
  /** Electron executable launched as Node (not an ordinary node.exe). */
  executable: string
  /** Built Chat Workspace backend entry inside <root>/backend/. */
  entrypoint: string
  /**
   * Native Job supervisor. Mandatory in production to contain all native
   * descendants after server crash (same job_owner contract as old Host).
   */
  jobOwnerExecutable?: string
  workspace?: string
  conversationId?: string
  runtimeConfig?: string
  databaseRoot?: string
  mcpConfig?: string
  modelGrant?: string
  startupTimeoutMs?: number
  shutdownTimeoutMs?: number
}>

export type BackendExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>
export type BackendProcessOptions = Readonly<{
  /** Reserved exclusively for child fixture tests; never deserialize from JSON. */
  allowDirectForTests?: boolean
  /** Called once on unexpected exit AFTER readiness, not on deliberate stop. */
  onUnavailable?: (exit: BackendExit) => void
}>

export class BackendProcessFault extends Error {
  readonly source = "harness_server"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string) {
    super(message)
    this.name = "BackendProcessFault"
  }
}
function fail(operation: string, type: string, message: string): never {
  throw new BackendProcessFault(operation, type, message)
}
function absolute(label: string, input: unknown): string {
  if (typeof input !== "string" || !isAbsolute(input) || input.includes("\0"))
    return fail("configure", "invalid_argument", label + " must be an absolute trusted path")
  return resolve(input)
}
function duration(value: number | undefined, fallback: number, field: string) {
  const ms = value ?? fallback
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 120_000)
    return fail("configure", "invalid_argument", field + " must be 1..120000 ms")
  return ms
}
async function regularFile(label: string, path: string) {
  try {
    if (!(await stat(path)).isFile())
      return fail("configure", "invalid_argument", label + " is not a file")
    return await realpath(path)
  } catch {
    return fail("configure", "dependency_unavailable", label + " cannot be opened")
  }
}
function within(root: string, entry: string): boolean {
  const child = relative(root, entry)
  return !!child && child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child)
}
function selectEnvironment(spec: BackendSpawnSpec, root: string,
  ownerToken: string): NodeJS.ProcessEnv {
  // Do not leak server bearer, config file, OAuth secrets or LAN authorization
  // to a child. Electron/native dependencies need only OS runtime variables.
  const environment: NodeJS.ProcessEnv = {}
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "PROGRAMDATA", "ProgramFiles", "ProgramFiles(x86)", "LANG", "LC_ALL"] as const) {
    if (process.env[key] !== undefined) environment[key] = process.env[key]
  }
  environment.ELECTRON_RUN_AS_NODE = "1"
  environment.HH_WORKSPACE_HOST_STDIN = "1"
  environment.HH_DESKTOP_ROOT = root
  // This capability is for the child Backend only. It must not appear in the
  // readiness descriptor, published server config, URLs or emitted errors.
  environment.HH_CHAT_GATEWAY_OWNER_TOKEN = ownerToken
  environment.HH_DESKTOP_WORKSPACE = spec.workspace ?? root
  environment.HH_DESKTOP_CONVERSATION = spec.conversationId ?? "auto"
  if (spec.runtimeConfig) environment.HH_DESKTOP_RUNTIME = spec.runtimeConfig
  if (spec.databaseRoot) environment.HH_DESKTOP_DATABASE_ROOT = spec.databaseRoot
  if (spec.mcpConfig) environment.HH_DESKTOP_MCP_CONFIG = spec.mcpConfig
  if (spec.modelGrant) environment.HH_DESKTOP_MODEL_GRANT = spec.modelGrant
  return environment
}

/**
 * Only accepted readiness protocol:
 * {"type":"workspace_ready","url":"http://127.0.0.1:<port>/<48hex>/index.html"}
 * Converts URL to the actual backend POST /<bearer>/api; no synthetic token.
 */
export function parseWorkspaceReady(line: string): Readonly<{ url: string; apiUrl: string }> {
  if (typeof line !== "string" || Buffer.byteLength(line, "utf8") > 8192)
    return fail("readiness", "protocol_error", "Backend readiness line exceeds the protocol limit")
  let value: unknown
  try { value = JSON.parse(line) }
  catch { return fail("readiness", "protocol_error", "Backend readiness is not JSON") }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("readiness", "protocol_error", "Backend readiness must be an object")
  const data = value as Record<string, unknown>
  if (data.type !== "workspace_ready" || typeof data.url !== "string"
    || (Object.keys(data).length !== 2 && Object.keys(data).length !== 3)
    || Object.keys(data).some(key => !["type", "url", "remote_url"].includes(key))
    || Object.hasOwn(data, "remote_url")) {
    // Forbid LAN/remote URLs in this private server-managed V0.
    return fail("readiness", "protocol_error", "Backend readiness descriptor is not private")
  }
  let url: URL
  try { url = new URL(data.url) }
  catch { return fail("readiness", "protocol_error", "Backend readiness URL is invalid") }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1"
    || !url.port || url.username || url.password || url.search || url.hash
    || !/^\/[a-f0-9]{48}\/index\.html$/.test(url.pathname))
    return fail("readiness", "protocol_error", "Backend readiness is not a private bearer URL")
  return { url: url.href, apiUrl: new URL("api", url).href }
}

async function verifyReadyEndpoint(url: string, timeoutMs: number): Promise<void> {
  // Workspace reports a random bearer URL, but an unbound/stale token is not
  // readiness. Perform a SAFE GET for the already existing index resource
  // rather than submitting any business request (even a dummy one).
  try {
    const response = await fetch(url, {
      method: "GET", redirect: "error", cache: "no-store", credentials: "omit",
      signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
    })
    const contentType = response.headers.get("content-type") ?? ""
    await response.body?.cancel()
    if (response.status !== 200 || !/^text\/html\b/i.test(contentType))
      return fail("readiness", "dependency_unavailable",
        "Backend readiness URL did not serve an HTML workspace")
  } catch {
    return fail("readiness", "dependency_unavailable",
      "Backend readiness URL is not reachable")
  }
}

/**
 * A build lacking the managed owner guard is NOT safe to admit to Gateway,
 * even if it serves a valid readiness HTML page. Both probes use malformed
 * JSON and cannot invoke native Session work:
 *  - without capability: 403 before parsing;
 *  - with capability: parser rejects, but the owner guard did accept it.
 */
async function verifyManagedMutationGuard(apiUrl: string,
  ownerToken: string, timeoutMs: number): Promise<void> {
  const endpoint = new URL(apiUrl)
  for (const owned of [false, true]) {
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(owned ? { "X-HH-Gateway-Owner": ownerToken } : {}),
        },
        body: "{",
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
      })
    } catch {
      return fail("readiness", "dependency_unavailable",
        "Managed Backend owner check could not be verified")
    }
    await response.body?.cancel().catch(() => undefined)
    // Only the known invalid-JSON parser responses (400 test fixture / 500
    // canonical Backend) prove the second request passed the owner guard.
    // A 2xx, 404 or 503 must not silently be treated as an authenticated
    // readiness capability.
    if (!owned && response.status !== 403
      || owned && response.status !== 400 && response.status !== 500) {
      return fail("readiness", "owner_guard_unavailable",
        "Backend did not prove the required managed mutation boundary")
    }
  }
}

/**
 * Real child ownership. No process is spawned before all local paths validate.
 * Exit/unavailable is authoritative; this manager NEVER restarts or fails over.
 *
 * Child stderr is drained but never copied/logged: native errors may contain
 * bearer URL, account paths or model secrets. Errors exposed to callers are
 * categorical, never raw platform error text.
 */
export async function startBackendProcess(
  spec: BackendSpawnSpec,
  options: BackendProcessOptions = {},
) {
  if (!spec || typeof spec !== "object")
    return fail("configure", "invalid_argument", "Trusted backend spawn spec is required")
  const root = absolute("root", spec.root)
  const executable = await regularFile("executable", absolute("executable", spec.executable))
  const entrypoint = await regularFile("entrypoint", absolute("entrypoint", spec.entrypoint))
  const canonicalRoot = await realpath(root).catch(() =>
    fail("configure", "dependency_unavailable", "Trusted backend root cannot be opened"))
  const backendRoot = resolve(canonicalRoot, "backend")
  if (!within(backendRoot, entrypoint) || !entrypoint.endsWith(".mjs"))
    return fail("configure", "invalid_argument",
      "Backend entry must be a built .mjs inside the trusted root/backend directory")
  const supervised = spec.jobOwnerExecutable !== undefined
  if (!supervised && options.allowDirectForTests !== true)
    return fail("configure", "supervisor_required",
      "Native Job owner executable is required to contain backend descendants")
  const jobOwner = supervised
    ? await regularFile("jobOwnerExecutable",
      absolute("jobOwnerExecutable", spec.jobOwnerExecutable))
    : null
  const startupTimeout = duration(spec.startupTimeoutMs, 30_000, "startupTimeoutMs")
  const shutdownTimeout = duration(spec.shutdownTimeoutMs, 30_000, "shutdownTimeoutMs")
  for (const key of ["workspace", "runtimeConfig", "databaseRoot", "mcpConfig"] as const)
    if (spec[key] !== undefined) absolute(key, spec[key])
  if (spec.conversationId !== undefined
    && (typeof spec.conversationId !== "string" || !spec.conversationId
      || spec.conversationId.length > 256 || spec.conversationId.includes("\0")))
    return fail("configure", "invalid_argument", "Conversation ID is invalid")
  if (spec.modelGrant !== undefined
    && (typeof spec.modelGrant !== "string" || !spec.modelGrant
      || spec.modelGrant.includes("\0")))
    return fail("configure", "invalid_argument", "Model grant is invalid")

  // Generated in server-owned memory for each child, never derived from a
  // user-supplied config value or reused after a child exits.
  const ownerToken = randomBytes(32).toString("hex")
  const file = jobOwner ?? executable
  const args = jobOwner
    ? ["--parent-pid", String(process.pid), "--", executable, entrypoint]
    : [entrypoint]
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(file, args, {
      cwd: canonicalRoot, env: selectEnvironment(spec, canonicalRoot, ownerToken),
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    })
  } catch {
    return fail("spawn", "dependency_unavailable", "Backend process could not be created")
  }
  let status: "starting" | "ready" | "stopping" | "stopped" | "unavailable" = "starting"
  let closeInfo: BackendExit | null = null
  let closeSettled = false
  let completeExit!: (exit: BackendExit) => void
  const exited = new Promise<BackendExit>(done => { completeExit = done })
  let startupReject!: (cause: BackendProcessFault) => void
  let startupResolve!: (value: ReturnType<typeof parseWorkspaceReady>) => void
  const readiness = new Promise<ReturnType<typeof parseWorkspaceReady>>((done, reject) => {
    startupResolve = done
    startupReject = reject
  })
  let line = ""
  let seenReady = false
  let failedStartup = false
  const failed = (type: string, message: string) => {
    if (status === "starting" && !failedStartup) {
      failedStartup = true
      startupReject(new BackendProcessFault("readiness", type, message))
    } else if (status === "ready") {
      status = "unavailable"
      // A second readiness/diagnostic stdout line violates the protocol.
      options.onUnavailable?.({ code: null, signal: null })
      child.kill()
    }
  }
  child.stdout.on("data", chunk => {
    line += chunk.toString("utf8")
    if (Buffer.byteLength(line, "utf8") > 8192)
      return failed("protocol_error", "Backend readiness output overflow")
    let candidate: ReturnType<typeof parseWorkspaceReady> | null = null
    for (;;) {
      const newline = line.indexOf("\n")
      if (newline < 0) break
      const next = line.slice(0, newline).trimEnd()
      line = line.slice(newline + 1)
      if (seenReady) return failed("protocol_error", "Multiple backend readiness lines")
      seenReady = true
      try { candidate = parseWorkspaceReady(next) }
      catch { failed("protocol_error", "Backend readiness protocol rejected") }
    }
    if (candidate !== null && !failedStartup) startupResolve(candidate)
  })
  child.stderr.resume() // Never persist, log or reflect stderr (may include secrets).
  child.stdin.on("error", () => { /* Graceful EOF may race exit. */ })
  child.once("error", () => failed("dependency_unavailable", "Backend spawn failed"))
  child.once("close", (code, signal) => {
    closeInfo = { code, signal }
    closeSettled = true
    completeExit(closeInfo)
    if (status === "starting") failed("dependency_unavailable", "Backend exited before readiness")
    else if (status === "ready") {
      status = "unavailable"
      options.onUnavailable?.(closeInfo)
    } else if (status === "stopping") status = "stopped"
  })

  let startupTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const ready = await Promise.race([
      readiness,
      new Promise<never>((_done, reject) => {
        startupTimer = setTimeout(() => reject(new BackendProcessFault("readiness", "timeout",
          "Backend startup timed out; process outcome is unknown")), startupTimeout)
      }),
    ])
    if (failedStartup || closeSettled || status !== "starting")
      return fail("readiness", "dependency_unavailable", "Backend exited before handoff")
    await verifyReadyEndpoint(ready.url, startupTimeout)
    await verifyManagedMutationGuard(ready.apiUrl, ownerToken, startupTimeout)
    if (failedStartup || closeSettled || status !== "starting")
      return fail("readiness", "dependency_unavailable", "Backend exited during health probe")
    status = "ready"
    let stopTask: Promise<void> | null = null
    const stop = (): Promise<void> => {
      if (stopTask) return stopTask
      stopTask = (async () => {
        if (status === "stopped" || status === "unavailable") {
          if (!closeSettled) child.kill()
          await exited
          status = "stopped"
          return
        }
        status = "stopping"
        child.stdin.end()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([exited, new Promise<void>(done => {
            timer = setTimeout(done, shutdownTimeout)
          })])
        } finally { if (timer) clearTimeout(timer) }
        if (!closeSettled) {
          child.kill() // Native job owner also revokes its owned descendants.
          await Promise.race([exited, new Promise<void>((_done, reject) => {
            const killTimer = setTimeout(() => reject(new BackendProcessFault("stop",
              "process_lingering", "Backend could not be terminated")), shutdownTimeout)
            void exited.finally(() => clearTimeout(killTimer))
          })])
        }
        status = "stopped"
      })()
      return stopTask
    }
    return {
      pid: child.pid ?? 0,
      url: ready.url,
      apiUrl: ready.apiUrl,
      /** Private capability consumed only by the Gateway backend HTTP port. */
      ownerToken,
      get status() { return status },
      get lastExit() { return closeInfo },
      exited,
      stop,
    }
  } catch (cause) {
    child.stdin.end()
    if (!closeSettled) child.kill()
    await Promise.race([exited, new Promise<void>(done => setTimeout(done, Math.min(2000, shutdownTimeout)))])
    if (cause instanceof BackendProcessFault) throw cause
    return fail("readiness", "protocol_error", "Backend readiness was rejected")
  } finally {
    if (startupTimer) clearTimeout(startupTimer)
  }
}
