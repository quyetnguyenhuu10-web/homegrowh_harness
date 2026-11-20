import { mkdir, readFile, writeFile } from "node:fs/promises"
import { parse } from "smol-toml"
import { basename, resolve } from "node:path"

import { hostError } from "../error.shared_leaf.js"
type HHError = ReturnType<typeof hostError>
type NormalizeError = (cause: unknown, context: { source: string; operation: string; data?: unknown[] }) => HHError
import type { DatabaseApi } from "./database-api.contract.js"
import { isJsonObject } from "./json-object.shared_leaf.js"
import type { ConversationAccess, ConversationAccessSelection, ConversationRepository, ConversationApi } from "./conversation-api.contract.js";


export type { ConversationAccess } from "./conversation-api.contract.js";
export type { ConversationAccessState } from "./conversation-api.contract.js";

export type { ConversationAccessSelection } from "./conversation-api.contract.js";

export type { ConversationRepository } from "./conversation-api.contract.js";

export type { ConversationValue } from "./conversation-api.contract.js";

export type { ConversationApi } from "./conversation-api.contract.js";

// The CLI composition root owns native locking. Conversation state only
// requires this operation-level port and never creates a lock client.
type RepositoryFile = {
  read(): Promise<string>
  write(value: string): Promise<void>
  commit(): Promise<void>
  close(): Promise<void>
}
type OpenRepositoryFile = (path: string) => Promise<RepositoryFile>

const CONVERSATION_CONFIG = new URL("../../../../../../configs/conversation.toml", import.meta.url)
const DATABASE_FILE = "conversation.db"
const REPOSITORY_FILE = "repo.json"

function validAccess(value: unknown): value is ConversationAccess {
  return value === "approval_required" || value === "full_access" || value === "read_only"
    || value === "none" || value === "internet_client"
}


function pathKey(value: string): string {
  return resolve(value).replace(/[\\/]+$/, "").toLowerCase()
}

function conversationError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return { source: "cli_conversation", operation, type, message, data, causes: [] }
}

async function databaseRoot(): Promise<string> {
  const source = await readFile(CONVERSATION_CONFIG, "utf8")
  const parsed: unknown = parse(source)
  if (!isJsonObject(parsed)) {
    throw hostError("database_root", "configuration_error", "conversation.toml must be a table")
  }
  const storage = parsed.storage
  if (!isJsonObject(storage)) {
    throw hostError("database_root", "configuration_error", "conversation.toml storage must be a table", [{ path: CONVERSATION_CONFIG.pathname }])
  }
  const directory = storage.conversation_db_directory
  if (typeof directory !== "string" || directory.length === 0) {
    throw hostError("database_root", "configuration_error", "conversation.toml storage.conversation_db_directory must be a non-empty string", [{ path: CONVERSATION_CONFIG.pathname }])
  }
  return resolve(directory)
}

function isRepository(value: unknown): value is ConversationRepository {
  if (!isJsonObject(value)) return false
  return typeof value.path === "string"
    && (validAccess(value.access) || value.access === "pending")
    && (value.filesystem_access === "read_only" || value.filesystem_access === "read_write")
    && (value.network_access === "none" || value.network_access === "internet_client")
}

function normalizedRepository(value: unknown): ConversationRepository | null {
  if (!isRepository(value)) return null
  // Only supported access fields are carried forward from older repo.json files.
  return { path: value.path, access: value.access,
    filesystem_access: value.filesystem_access, network_access: value.network_access }
}

function lockedRepository(raw: string, operation: string, workspace: string): ConversationRepository & { access: ConversationAccess } {
  const document: unknown = JSON.parse(raw)
  const value = isJsonObject(document) ? document.repository : null
  const current = normalizedRepository(value)
  if (current === null || pathKey(current.path) !== pathKey(workspace)) {
    throw conversationError(operation, "state_error", "Conversation repository has invalid permissions or workspace", [
      { repository: value, workspace },
    ])
  }
  if (current.access === "pending") {
    throw conversationError(operation, "state_error", "Conversation repository access is pending")
  }
  return { ...current, access: current.access }
}

async function readRepository(path: string, normalize_error: NormalizeError): Promise<ConversationRepository | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    if (!isJsonObject(parsed)) return null
    const repository = parsed.repository
    return normalizedRepository(repository)
  } catch (cause) {
    if (isJsonObject(cause) && cause.code === "ENOENT") return null
    throw normalize_error(cause, { source: "cli_conversation", operation: "read_repository", data: [{ path }] })
  }
}

async function writeRepository(path: string, conversationId: string, repository: ConversationRepository): Promise<void> {
  await writeFile(path, `${JSON.stringify({ conversation_id: conversationId, repository }, null, 2)}\n`, "utf8")
}

async function createConversationState(
  workspace: string,
  conversationArgument: string,
  openRepositoryFile: OpenRepositoryFile,
  normalize_error: NormalizeError,
  defaultAccess?: ConversationAccessSelection,
  databaseApi?: DatabaseApi,
): Promise<ConversationApi> {
  const repositoryName = basename(resolve(workspace))
  if (!repositoryName) throw hostError("create_conversation", "validation_error", "workspace does not have a repository name", [{ workspace }])
  const conversationId = conversationArgument === "new" ? crypto.randomUUID() : conversationArgument
  const dbPath = resolve(await databaseRoot(), repositoryName, conversationId)
  const repositoryFile = resolve(dbPath, REPOSITORY_FILE)
  const dbFile = DATABASE_FILE
  let repository = await readRepository(repositoryFile, normalize_error)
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
          lockedRepository(await locked.read(), "set_access", workspace)
          const next: ConversationRepository = {
            path: workspace,
            access: access.id,
            filesystem_access: access.filesystem_access,
            network_access: access.network_access,
          }
          await locked.write(`${JSON.stringify({ conversation_id: conversationId, repository: next }, null, 2)}\n`)
          // User-selected permissions are persistent; a pending registration is not.
          await locked.commit()
          repository = next
        } finally { await locked.close() }

        if (databaseApi !== undefined) {
          const now = BigInt(Date.now())
          await databaseApi.appendEvent(dbPath, dbFile, {
            kind: "event",
            sequence: now,
            timestamp_ms: now,
            source: "host_cli",
            level: 2,
            type: "workspace_access",
            references: [{ type: "conversation_id", value: conversationId }],
            data: repository,
          })
        }
      })
    },
    async acquireAccessPending() {
      return run(async () => {
        if (pending) throw conversationError("acquire_access_pending", "state_error", "Access registration is active")
        const file = await openRepositoryFile(repositoryFile)
        try {
          const current = lockedRepository(await file.read(), "acquire_access_pending", workspace)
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
        // Native close rolls back uncommitted pending bytes before releasing
        // the OS handle. A failed rollback is returned as HHError.
        await owned.file.close()
        repository = owned.original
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
  openRepositoryFile: OpenRepositoryFile, normalize_error: NormalizeError, defaultAccess?: ConversationAccessSelection,
  databaseApi?: DatabaseApi): Promise<ConversationApi> {
  try { return await createConversationState(workspace, conversationArgument, openRepositoryFile, normalize_error, defaultAccess, databaseApi) }
  catch (cause) { throw normalize_error(cause, { source: "cli_conversation", operation: "create", data: [{ workspace, conversationArgument }] }) }
}
