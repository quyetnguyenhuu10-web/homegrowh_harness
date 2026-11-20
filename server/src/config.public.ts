import { readFile } from "node:fs/promises"
import { isAbsolute } from "node:path"

export type ServerBackendSpawnConfig = Readonly<{
  root: string
  executable: string
  entrypoint: string
  jobOwnerExecutable: string
  workspace?: string
  conversationId?: string
  runtimeConfig?: string
  databaseRoot?: string
  mcpConfig?: string
  modelGrant?: string
  startupTimeoutMs?: number
  shutdownTimeoutMs?: number
}>
export type ServerBackendEntry = Readonly<{
  backendId: string
  timeoutMs?: number
  /** Legacy migration-only: URL of a pre-existing backend process. */
  apiUrl?: string
  /** Server-owned spawn: URL is populated ONLY from child workspace_ready. */
  spawn?: ServerBackendSpawnConfig
}>

/** Only a locally selected JSON file and process environment are authority. */
export type TrustedServerConfig = Readonly<{
  app: Readonly<{
    dbFile: string
    streamEpoch: string
    backends: readonly ServerBackendEntry[]
    users: readonly Readonly<{
      userId: string
      clientIds: readonly string[]
      conversations: readonly Readonly<{ conversationId: string; backendId: string }>[]
    }>[]
  }>
  /** HTTP must bind 127.0.0.1, not a configurable public address. */
  port: number
  /** Only the CLI/authenticator receives this token; never log or serialize it. */
  token: string
  /** Static server-side principal selected for the single V0 bearer. */
  principal: Readonly<{ userId: string; clientId: string }>
  /** Optional private, read-only backend replay and per-device ACK lane. */
  eventRelay: Readonly<{ enabled: boolean; pollMs: number }>
}>

export class ServerConfigFault extends Error {
  readonly source = "harness_server"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string) {
    super(message)
    this.name = "ServerConfigFault"
  }
}
function fail(type: string, message: string): never {
  throw new ServerConfigFault("load_config", type, message)
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("invalid_argument", "Trusted server JSON must contain objects")
  return value as Record<string, unknown>
}
function string(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value.length > 256 || value.includes("\0"))
    return fail("invalid_argument", "Invalid " + name + " in trusted server config")
  return value
}
function array(value: unknown, name: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512)
    return fail("invalid_argument", "Invalid " + name + " list in trusted server config")
  return value
}

/**
 * V0 config:
 *   HH_SERVER_CONFIG_FILE=<absolute path to locally owned JSON>
 *   HH_SERVER_INTERNAL_TOKEN=<random 32+ char secret>
 *   HH_SERVER_PORT=<0..65535, optional; defaults to 0 for ephemeral loopback>
 *
 * JSON: { dbFile, streamEpoch, backends:[{backendId,spawn:{...},timeoutMs?}],
 *         users:[{userId,clientIds,conversations:[{conversationId,backendId}]}],
 *         eventRelay?:{enabled:true,pollMs?:250..60000} }
 * A legacy apiUrl-only backend remains available solely during migration;
 * managed variants MUST NOT specify apiUrl (no stale URL override).
 *
 * Multi-user is deliberately disabled until legacy Chat Workspace backend
 * supplies tenant-specific DB ownership. This function does no network I/O.
 */
export async function loadServerConfig(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<TrustedServerConfig> {
  const configPath = env.HH_SERVER_CONFIG_FILE
  if (!configPath || !isAbsolute(configPath))
    return fail("invalid_argument", "HH_SERVER_CONFIG_FILE must be an absolute local path")
  const token = env.HH_SERVER_INTERNAL_TOKEN
  if (!token || token.length < 32 || token.length > 256 || /[\s\0]/.test(token))
    return fail("invalid_argument", "HH_SERVER_INTERNAL_TOKEN must be a strong secret")
  const rawPort = env.HH_SERVER_PORT ?? "0"
  if (!/^(0|[1-9][0-9]{0,4})$/.test(rawPort) || Number(rawPort) > 65535)
    return fail("invalid_argument", "HH_SERVER_PORT must be 0..65535")
  let raw: string
  try { raw = await readFile(configPath, "utf8") }
  catch { return fail("config_unavailable", "Cannot read trusted server config file") }
  if (Buffer.byteLength(raw, "utf8") > 128 * 1024)
    return fail("invalid_argument", "Trusted server config file is too large")
  let json: unknown
  try { json = JSON.parse(raw) }
  catch { return fail("invalid_argument", "Trusted server config is not valid JSON") }
  const root = object(json)
  const dbFile = string(root.dbFile, "dbFile")
  if (!isAbsolute(dbFile))
    return fail("invalid_argument", "Journal dbFile must be an absolute path")
  const streamEpoch = string(root.streamEpoch, "streamEpoch")
  const backends = array(root.backends, "backends").map(value => {
    const entry = object(value)
    const backendId = string(entry.backendId, "backendId")
    const timeoutMs = entry.timeoutMs
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs)
      || typeof timeoutMs !== "number" || timeoutMs < 1 || timeoutMs > 120_000))
      return fail("invalid_argument", "Backend timeoutMs is invalid")
    if (Object.hasOwn(entry, "spawn") === Object.hasOwn(entry, "apiUrl"))
      return fail("invalid_argument",
        "Backend must have exactly one trusted spawn specification or legacy apiUrl")
    if (Object.hasOwn(entry, "apiUrl")) {
      if (typeof entry.apiUrl !== "string" || entry.apiUrl.length > 2048)
        return fail("invalid_argument", "Backend apiUrl is invalid")
      return { backendId, apiUrl: entry.apiUrl,
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}) }
    }
    const spawn = object(entry.spawn)
    const keys = ["root", "executable", "entrypoint", "jobOwnerExecutable",
      "workspace", "conversationId", "runtimeConfig", "databaseRoot", "mcpConfig",
      "modelGrant", "startupTimeoutMs", "shutdownTimeoutMs"]
    if (Object.keys(spawn).some(key => !keys.includes(key)))
      return fail("invalid_argument", "Unexpected backend spawn setting")
    for (const key of ["root", "executable", "entrypoint", "jobOwnerExecutable"] as const) {
      if (!isAbsolute(string(spawn[key], key)))
        return fail("invalid_argument", "Backend spawn paths must be absolute")
    }
    const result: Record<string, unknown> = {}
    for (const key of ["root", "executable", "entrypoint", "jobOwnerExecutable"] as const)
      result[key] = spawn[key]
    for (const key of ["workspace", "runtimeConfig", "databaseRoot", "mcpConfig"] as const) {
      if (spawn[key] !== undefined) {
        const path = string(spawn[key], key)
        if (!isAbsolute(path))
          return fail("invalid_argument", "Backend configuration paths must be absolute")
        result[key] = path
      }
    }
    if (spawn.conversationId !== undefined)
      result.conversationId = string(spawn.conversationId, "conversationId")
    if (spawn.modelGrant !== undefined)
      result.modelGrant = string(spawn.modelGrant, "modelGrant")
    for (const key of ["startupTimeoutMs", "shutdownTimeoutMs"] as const) {
      const ms = spawn[key]
      if (ms !== undefined && (typeof ms !== "number" || !Number.isSafeInteger(ms)
        || ms < 1 || ms > 120_000))
        return fail("invalid_argument", "Backend process timeout is invalid")
      if (typeof ms === "number") result[key] = ms
    }
    return { backendId, spawn: result as ServerBackendSpawnConfig,
      ...(typeof timeoutMs === "number" ? { timeoutMs } : {}) }
  })
  const users = array(root.users, "users")
  if (users.length !== 1)
    return fail("tenant_isolation_unavailable",
      "V0 requires one user until backend user database isolation is implemented")
  const configuredUsers = users.map(value => {
    const user = object(value)
    const userId = string(user.userId, "userId")
    const clientIds = array(user.clientIds, "clientIds")
      .map(item => string(item, "clientId"))
    const conversations = array(user.conversations, "conversations").map(item => {
      const conversation = object(item)
      return {
        conversationId: string(conversation.conversationId, "conversationId"),
        backendId: string(conversation.backendId, "backendId"),
      }
    })
    return { userId, clientIds, conversations }
  })
  const selected = configuredUsers[0]!
  let eventRelay: TrustedServerConfig["eventRelay"] = { enabled: false, pollMs: 1000 }
  if (root.eventRelay !== undefined) {
    const relay = object(root.eventRelay)
    if (Object.keys(relay).some(key => key !== "enabled" && key !== "pollMs")
      || typeof relay.enabled !== "boolean")
      return fail("invalid_argument", "eventRelay must contain explicit boolean enabled")
    const pollMs = relay.pollMs ?? 1000
    if (typeof pollMs !== "number" || !Number.isSafeInteger(pollMs)
      || pollMs < 250 || pollMs > 60_000)
      return fail("invalid_argument", "eventRelay.pollMs must be between 250 and 60000")
    eventRelay = { enabled: relay.enabled, pollMs }
  }
  return {
    app: { dbFile, streamEpoch, backends, users: configuredUsers },
    port: Number(rawPort), token,
    principal: { userId: selected.userId, clientId: selected.clientIds[0]! },
    eventRelay,
  }
}
