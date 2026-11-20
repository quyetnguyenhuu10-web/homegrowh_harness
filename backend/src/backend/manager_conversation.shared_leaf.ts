/** @shared-leaf-reason: Two Public composition owners call the same repository
 * validation, exclusive creation and rollback implementation. One source of
 * filesystem operations preserves native failure causes and repository IDs.
 * @shared-leaf-alternatives: The former Public-to-Public import coupled the
 * Host to another independent Public lifecycle; duplicating creation would
 * diverge on rollback, workspace identity and error chains. */
import type { ManagedConversation } from "./manager_conversation.contract.js"
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { basename, isAbsolute, join, resolve } from "node:path"
import { randomUUID } from "node:crypto"

/** One canonical repository creation implementation; both Public application
 * and legacy standalone Public entry inject the same original error normalizer.
 * All filesystem validation, exclusive creation and rollback remain here. */
type HHError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: HHError[] }
export type NormalizeManagedConversationError = (cause: unknown,
  context: { source: string; operation: string; data?: unknown[] }) => HHError

export function createManagedConversationOwner(normalize_error: NormalizeManagedConversationError) {
type Repository = {
  path: string
  access: "none"
  filesystem_access: "read_write"
  network_access: "none"
}

function fail(type: string, message: string, data: Record<string, unknown>, cause?: unknown): never {
  throw { source: "desktop_manager_conversation", operation: "add_repo", type,
    message, data: [data], causes: cause === undefined ? [] : [normalize_error(cause, {
      source: "desktop_manager_conversation", operation: "add_repo",
    })] } satisfies HHError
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
        fail("state_error", "Existing conversation is missing repo.json", { path: configPath }, cause)
      throw cause
    }
    let document: unknown
    try { document = JSON.parse(raw) }
    catch (cause) { fail("state_error", "Existing repo.json is invalid JSON", { path: configPath }, cause) }
    if (!object(document) || document.conversation_id !== entry.name
      || !object(document.repository) || typeof document.repository.path !== "string"
      || !sameWorkspace(document.repository.path, workspace)
      || (document.repository.filesystem_access !== "read_write"
        && document.repository.filesystem_access !== "read_only")
      || (document.repository.network_access !== "none"
        && document.repository.network_access !== "internet_client")
      || typeof document.repository.access !== "string"
      || (document.chat_vendor !== undefined && (!object(document.chat_vendor)
        || typeof document.chat_vendor.extension_id !== "string"
        || !/^[a-z][a-z0-9-]{0,79}$/.test(document.chat_vendor.extension_id)))) {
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
async function addRepo(
  repo: string, conversationId: string, conversationDbDirectory: string, vendorExtensionId?: string,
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
  if (vendorExtensionId !== undefined && (typeof vendorExtensionId !== "string"
    || !/^[a-z][a-z0-9-]{0,79}$/.test(vendorExtensionId)))
    fail("validation_error", "Invalid vendor extension ID", { vendor_extension_id: vendorExtensionId })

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
        fail("state_error", "Conversation ID already exists", { conversation_id: id, path: conversationDirectory }, cause)
      throw cause
    }

    try {
      await mkdir(terminalLogsPath)
      const repository: Repository = { path: workspace, access: "none",
        filesystem_access: "read_write", network_access: "none" }
      const document: Record<string, unknown> = {
        conversation_id: id,
        database_file: "conversation.db",
        repository,
        ...(vendorExtensionId ? { chat_vendor: { extension_id: vendorExtensionId } } : {}),
      }
      await writeFile(repoJsonPath, JSON.stringify(document, null, 2) + "\n",
        { encoding: "utf8", flag: "wx" })
    } catch (cause) {
      // Only remove this call's newly-created conversation. Never delete an
      // existing conversation or another repository while rolling back.
      try { await rm(conversationDirectory, { recursive: true, force: true }) }
      catch (cleanup) {
        throw { source: "desktop_manager_conversation", operation: "add_repo", type: "dependency_error",
          message: "Conversation creation and rollback failed", data: [{ path: conversationDirectory }],
          causes: [normalize_error(cause, { source: "desktop_manager_conversation", operation: "add_repo" }),
            normalize_error(cleanup, { source: "desktop_manager_conversation", operation: "rollback" })] } satisfies HHError
      }
      throw cause
    }
    return { repo: name, conversation_id: id, conversation_db_path: conversationDirectory,
      repo_json_path: repoJsonPath, terminal_logs_path: terminalLogsPath, created_repo: createdRepo }
  } catch (cause) {
    throw normalize_error(cause, { source: "desktop_manager_conversation", operation: "add_repo",
      data: [{ path: conversationDirectory }] })
  }
}
  return { addRepo }
}
