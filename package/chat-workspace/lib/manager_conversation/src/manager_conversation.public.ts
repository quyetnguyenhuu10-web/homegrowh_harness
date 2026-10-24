import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { basename, isAbsolute, join, resolve } from "node:path"
import { randomUUID } from "node:crypto"

export type ManagedConversation = {
  repo: string
  conversation_id: string
  conversation_db_path: string
  repo_json_path: string
  terminal_logs_path: string
  created_repo: boolean
}

type Repository = {
  path: string
  access: "none"
  filesystem_access: "read_write"
  network_access: "none"
}

type ManagerError = {
  source: "desktop_manager_conversation"
  operation: "add_repo"
  type: "validation_error" | "state_error" | "system_error"
  message: string
  data: Record<string, unknown>[]
  causes: ManagerError[]
}

function fail(type: ManagerError["type"], message: string, data: Record<string, unknown>): never {
  throw { source: "desktop_manager_conversation", operation: "add_repo", type,
    message, data: [data], causes: [] } satisfies ManagerError
}

function systemFailure(cause: unknown, path: string): ManagerError {
  const error = cause as NodeJS.ErrnoException
  return { source: "desktop_manager_conversation", operation: "add_repo", type: "system_error",
    message: error instanceof Error ? error.message : "Filesystem operation failed",
    data: [{ path: error?.path ?? path, code: error?.code ?? null }], causes: [] }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sameWorkspace(left: string, right: string): boolean {
  const first = resolve(left).replace(/[\\/]+$/, "")
  const second = resolve(right).replace(/[\\/]+$/, "")
  return process.platform === "win32" ? first.toLowerCase() === second.toLowerCase() : first === second
}

async function verifyRepository(directory: string, workspace: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      fail("state_error", "Repository directory contains an unexpected entry",
        { path: join(directory, entry.name) })
    }
    const configPath = join(directory, entry.name, "repo.json")
    let raw: string
    try { raw = await readFile(configPath, "utf8") }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT")
        fail("state_error", "Existing conversation is missing repo.json", { path: configPath })
      throw cause
    }
    let document: unknown
    try { document = JSON.parse(raw) }
    catch { fail("state_error", "Existing repo.json is invalid JSON", { path: configPath }) }
    if (!object(document) || document.conversation_id !== entry.name
      || !object(document.repository) || typeof document.repository.path !== "string"
      || !sameWorkspace(document.repository.path, workspace)
      || (document.repository.filesystem_access !== "read_write"
        && document.repository.filesystem_access !== "read_only")
      || (document.repository.network_access !== "none"
        && document.repository.network_access !== "internet_client")
      || typeof document.repository.access !== "string") {
      fail("state_error", "Repository identity or permissions disagree with existing repo.json",
        { path: configPath, workspace })
    }
  }
}

/**
 * Initialize <conversation_db_directory>/<basename(repo)>/<conversation_id>.
 * `repo` is the absolute workspace directory selected by the user, not its label.
 * `conversationId` may be "new" (generate UUID) or a caller-supplied safe ID.
 * Never creates conversation.db; the database owner creates it on first write.
 */
export async function addRepo(
  repo: string, conversationId: string, conversationDbDirectory: string,
): Promise<ManagedConversation> {
  if (typeof repo !== "string" || !repo.trim() || !isAbsolute(repo))
    fail("validation_error", "Repo must be an absolute workspace directory", { repo })
  if (typeof conversationDbDirectory !== "string" || !conversationDbDirectory.trim()
    || !isAbsolute(conversationDbDirectory))
    fail("validation_error", "conversation_db_directory must be an absolute path",
      { conversation_db_directory: conversationDbDirectory })
  if (typeof conversationId !== "string" || (conversationId !== "new"
    && !/^[A-Za-z0-9_-]{1,100}$/.test(conversationId)))
    fail("validation_error", "Invalid conversation ID", { conversation_id: conversationId })

  const workspace = resolve(repo)
  const root = resolve(conversationDbDirectory)
  const name = basename(workspace)
  if (!name || name === "." || name === "..")
    fail("validation_error", "Repo has no usable directory name", { repo })
  const id = conversationId === "new" ? randomUUID() : conversationId
  const repoDirectory = join(root, name)
  const conversationDirectory = join(repoDirectory, id)
  const repoJsonPath = join(conversationDirectory, "repo.json")
  const terminalLogsPath = join(conversationDirectory, "terminal_logs")

  try {
    if (!(await stat(workspace)).isDirectory())
      fail("validation_error", "Repo workspace is not a directory", { repo: workspace })
    await mkdir(root, { recursive: true })
    let createdRepo = false
    try {
      await mkdir(repoDirectory)
      createdRepo = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause
      // Never traverse a symbolic link or silently merge two different
      // workspaces that happen to have the same final directory name.
      if (!(await lstat(repoDirectory)).isDirectory())
        fail("state_error", "Repository path is not a real directory", { path: repoDirectory })
      await verifyRepository(repoDirectory, workspace)
    }

    try { await mkdir(conversationDirectory) }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST")
        fail("state_error", "Conversation ID already exists", { conversation_id: id, path: conversationDirectory })
      throw cause
    }

    try {
      await mkdir(terminalLogsPath)
      const repository: Repository = { path: workspace, access: "none",
        filesystem_access: "read_write", network_access: "none" }
      await writeFile(repoJsonPath, JSON.stringify({ conversation_id: id, database_file: "conversation.db", repository }, null, 2) + "\n",
        { encoding: "utf8", flag: "wx" })
    } catch (cause) {
      // Only remove this call's newly-created conversation. Never delete an
      // existing conversation or another repository while rolling back.
      try { await rm(conversationDirectory, { recursive: true, force: true }) }
      catch (cleanup) {
        const primary = systemFailure(cause, conversationDirectory)
        const secondary = systemFailure(cleanup, conversationDirectory)
        throw { ...primary, causes: [primary, secondary] } satisfies ManagerError
      }
      throw cause
    }
    return { repo: name, conversation_id: id, conversation_db_path: conversationDirectory,
      repo_json_path: repoJsonPath, terminal_logs_path: terminalLogsPath, created_repo: createdRepo }
  } catch (cause) {
    if (object(cause) && cause.source === "desktop_manager_conversation") throw cause
    throw systemFailure(cause, conversationDirectory)
  }
}
