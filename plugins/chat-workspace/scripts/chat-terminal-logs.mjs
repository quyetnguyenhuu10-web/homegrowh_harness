/** The same Chat-local terminal path policy is consumed by the physical
 * Workspace service and its Node tests without loading any application SDK. */
import { lstat, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"

const fault = (message, data = []) => ({
  source: "chat_workspace", operation: "executor_terminal_logs", type: "validation_error",
  message, data, causes: [],
})
const samePath = (left, right) => {
  const a = resolve(left), b = resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** TerminalRegistry appends terminal_logs/<terminalId> to this DIRECTORY.
 * It must resolve inside Chat's storage.workspace_db_directory, next to the
 * linked repo.json, regardless of Root's flat history directory. */
export async function resolveChatTerminalDirectory(workspaceRoot, conversationId, link) {
  if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot)
    || typeof conversationId !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(conversationId)
    || !link || typeof link !== "object" || Array.isArray(link)
    || typeof link.modelDirectory !== "string" || !isAbsolute(link.modelDirectory))
    throw fault("Invalid Chat-local terminal log owner")
  const root = resolve(workspaceRoot)
  const directory = resolve(root, conversationId)
  if (!samePath(link.modelDirectory, directory)
    || !samePath(dirname(directory), root)
    || samePath(directory, root))
    throw fault("Conversation terminal log path escapes Chat Workspace storage",
      [{ conversationId }])
  const [rootInfo, directoryInfo, physicalRoot, physicalDirectory] = await Promise.all([
    lstat(root), lstat(directory), realpath(root), realpath(directory),
  ])
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()
    || !directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()
    || !samePath(physicalRoot, root)
    || !samePath(physicalDirectory, directory)
    || !samePath(dirname(physicalDirectory), physicalRoot))
    throw fault("Chat terminal log owner contains a redirected directory",
      [{ conversationId }])
  const logs = join(directory, "terminal_logs")
  try {
    const logInfo = await lstat(logs)
    if (!logInfo.isDirectory() || logInfo.isSymbolicLink()
      || !samePath(await realpath(logs), logs))
      throw fault("Chat terminal_logs is not a local directory", [{ conversationId }])
  } catch (cause) {
    if (cause?.code !== "ENOENT") throw cause
  }
  return directory
}
