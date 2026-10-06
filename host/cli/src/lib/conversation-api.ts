import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"

import { PluginRegistry, normalize_error, type HHError, type PluginHandle } from "@hh/plugin-loader"

export type ConversationAccess = "approval_required" | "full_access" | "read_only"
export type ConversationAccessState = ConversationAccess | "pending"

export type ConversationAccessSelection = {
  id: string
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
}

export type ConversationRepository = {
  path: string
  access: ConversationAccessState
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
}

export type ConversationValue = {
  conversation_id: string
  db_path: string
  db_file: string
  repository: ConversationRepository | null
}

export type ConversationApi = {
  currentConversation(): ConversationValue
  setAccess(access: ConversationAccessSelection): Promise<void>
  acquireAccessPending(): Promise<{ repository: ConversationRepository; selected_access: ConversationAccess; token: string }>
  completePendingAccess(token: string): Promise<ConversationRepository>
  setErrorHandler(handler: (error: unknown) => void): void
}

type RepositoryFile = {
  read(): Promise<string>
  write(text: string): Promise<void>
  close(): Promise<void>
}

const CONVERSATION_CONFIG = new URL("../../../../configs/conversation.toml", import.meta.url)
const DATABASE_FILE = "conversation.db"
const REPOSITORY_FILE = "repo.json"
const DATABASE_MANIFEST = resolve(import.meta.dir, "../../../../plugins/database/plugin.json")

function validAccess(value: unknown): value is ConversationAccess {
  return value === "approval_required" || value === "full_access" || value === "read_only"
}

function pathKey(value: string): string {
  return resolve(value).replace(/[\\/]+$/, "").toLowerCase()
}

function conversationError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return { source: "cli_conversation", operation, type, message, data, causes: [] }
}

async function databaseRoot(): Promise<string> {
  const source = await Bun.file(CONVERSATION_CONFIG).text()
  const parsed = Bun.TOML.parse(source) as Record<string, unknown>
  const storage = parsed.storage
  if (typeof storage !== "object" || storage === null || Array.isArray(storage)) {
    throw new Error("conversation.toml storage must be a table")
  }
  const directory = (storage as Record<string, unknown>).conversation_db_directory
  if (typeof directory !== "string" || directory.length === 0) {
    throw new Error("conversation.toml storage.conversation_db_directory must be a non-empty string")
  }
  return resolve(directory)
}

function isRepository(value: unknown): value is ConversationRepository {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.path === "string"
    && (validAccess(item.access) || item.access === "pending")
    && (item.filesystem_access === "read_only" || item.filesystem_access === "read_write")
    && (item.network_access === "none" || item.network_access === "internet_client")
}

async function readRepository(path: string): Promise<ConversationRepository | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
    const repository = (parsed as Record<string, unknown>).repository
    return isRepository(repository) ? repository : null
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null
    throw normalize_error(cause, { source: "cli_conversation", operation: "read_repository", data: [{ path }] })
  }
}

async function writeRepository(path: string, conversationId: string, repository: ConversationRepository): Promise<void> {
  await writeFile(path, `${JSON.stringify({ conversation_id: conversationId, repository }, null, 2)}\n`, "utf8")
}

async function openRepositoryFile(path: string): Promise<RepositoryFile> {
  return {
    read: () => readFile(path, "utf8"),
    write: async text => { await writeFile(path, text, "utf8") },
    close: async () => {},
  }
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

async function createConversationState(
  workspace: string,
  conversationArgument: string,
  defaultAccess?: ConversationAccessSelection,
): Promise<ConversationApi> {
  const repositoryName = basename(resolve(workspace))
  if (!repositoryName) throw new Error(`workspace does not have a repository name: ${workspace}`)
  const conversationId = conversationArgument === "new" ? crypto.randomUUID() : conversationArgument
  const dbPath = resolve(await databaseRoot(), repositoryName, conversationId)
  const repositoryFile = resolve(dbPath, REPOSITORY_FILE)
  const dbFile = DATABASE_FILE
  let repository = await readRepository(repositoryFile)
  if (conversationArgument === "new") {
    if (defaultAccess === undefined || !validAccess(defaultAccess.id)) {
      throw conversationError("create_conversation", "configuration_error", "new conversation requires a valid default access", [
        { access: defaultAccess?.id ?? null },
      ])
    }
    repository = {
      path: workspace,
      access: defaultAccess.id,
      filesystem_access: defaultAccess.filesystem_access,
      network_access: defaultAccess.network_access,
    }
    await mkdir(dbPath, { recursive: true })
    await writeRepository(repositoryFile, conversationId, repository)
  } else {
    if (repository === null) {
      throw conversationError("resume_conversation", "state_error", "resume conversation repository is missing", [
        { conversation_id: conversationId, repository_file: repositoryFile },
      ])
    }
    if (pathKey(repository.path) !== pathKey(workspace)) {
      throw conversationError("resume_conversation", "state_error", "resume conversation repository does not match workspace", [
        { conversation_id: conversationId, workspace, repository_path: repository.path },
      ])
    }
  }
  const registry = new PluginRegistry()
  const databaseLoaded = await registry.load(DATABASE_MANIFEST)
  if (databaseLoaded.error !== null) return fail(databaseLoaded.error)
  const database = databaseLoaded.value
  let pending: { file: RepositoryFile; original: ConversationRepository; token: string } | null = null
  let errorHandler: ((error: unknown) => void) | null = null

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      const normalized = normalize_error(error, { source: "cli_conversation", operation: "repository" })
      errorHandler?.(normalized)
      throw normalized
    }
  }

  return {
    currentConversation() {
      return {
        conversation_id: conversationId,
        db_path: dbPath,
        db_file: dbFile,
        repository,
      }
    },
    async setAccess(access) {
      await run(async () => {
        if (!validAccess(access.id)) {
          throw conversationError("set_access", "validation_error", "access must be one of the configured conversation permissions", [
            { access: access.id },
          ])
        }
        if (pending) throw conversationError("set_access", "state_error", "Access registration is active")
        const locked = await openRepositoryFile(repositoryFile)
        try {
        const existing = JSON.parse(await locked.read()).repository as ConversationRepository
        if (existing?.access === "pending") {
          throw conversationError("set_access", "state_error", "conversation repository access is pending", [
            { conversation_id: conversationId, workspace },
          ])
        }
        repository = {
          path: workspace,
          access: access.id,
          filesystem_access: access.filesystem_access,
          network_access: access.network_access,
        }

        await locked.write(`${JSON.stringify({ conversation_id: conversationId, repository }, null, 2)}\n`)
        } finally { await locked.close() }

        const now = BigInt(Date.now())
        await value(await database.call(
          "append",
          dbPath,
          dbFile,
          {
            kind: "event",
            sequence: now,
            timestamp_ms: now,
            source: "host_cli",
            level: 2,
            type: "workspace_access",
            references: [{ type: "conversation_id", value: conversationId }],
            data: repository,
          },
        ))
      })
    },
    async acquireAccessPending() {
      return run(async () => {
        if (pending) throw conversationError("acquire_access_pending", "state_error", "Access registration is active")
        const file = await openRepositoryFile(repositoryFile)
        try {
          const current = JSON.parse(await file.read()).repository as ConversationRepository
          if (!isRepository(current) || !validAccess(current.access) || pathKey(current.path) !== pathKey(workspace)) {
            throw conversationError("acquire_access_pending", "state_error", "Repository is not available for registration", [{ repository: current }])
          }
          const token = crypto.randomUUID()
          pending = { file, original: { ...current }, token }
          repository = { ...current, access: "pending" }
          await file.write(`${JSON.stringify({ conversation_id: conversationId, repository }, null, 2)}\n`)
          return { repository, selected_access: current.access, token }
        } catch (cause) {
          pending = null
          try { await file.close() } catch (cleanup) {
            throw { ...conversationError("acquire_access_pending", "cleanup_error", "Access acquisition and cleanup failed"),
              causes: [normalize_error(cause, { source: "cli_conversation", operation: "acquire" }), normalize_error(cleanup, { source: "cli_conversation", operation: "close" })] }
          }
          throw cause
        }
      })
    },
    async completePendingAccess(token) {
      return run(async () => {
        const owned = pending
        if (!owned || owned.token !== token) throw conversationError("complete_pending_access", "state_error", "Access lease token does not match")
        // Keep ownership when restore/flush fails: no other caller may mutate pending.
        await owned.file.write(`${JSON.stringify({ conversation_id: conversationId, repository: owned.original }, null, 2)}\n`)
        repository = owned.original
        await owned.file.close()
        pending = null
        return repository
      })
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}

export async function createConversationApi(workspace: string, conversationArgument: string,
  defaultAccess?: ConversationAccessSelection): Promise<ConversationApi> {
  try { return await createConversationState(workspace, conversationArgument, defaultAccess) }
  catch (cause) { throw normalize_error(cause, { source: "cli_conversation", operation: "create", data: [{ workspace, conversationArgument }] }) }
}
