/** Chat Workspace, not Root/Session, owns the complete resident tool policy.
 * This owner reads its own workspace.sqlite/repo.json and runtimev2.toml.
 * The authoritative repo.json native file lock stays held for the whole Send.
 */
import { readFile } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import { parse } from "smol-toml"
import type { Access } from "@hh/desktop-protocol/types"

type ToolPolicy = Record<string, unknown>
type RepositoryLease = {
  network_access: "none" | "internet_client"
  host_loopback: boolean
  close(): Promise<void>
}
type RepositoryStore = {
  workspaceRoot: string
  get(conversationId: string): { repositoryPath: string } | null | undefined
  readAccess(conversationId: string, choices: readonly Access[]): Promise<Access>
  readFilesystemMode(conversationId: string): Promise<string>
  readHostLoopback(conversationId: string): Promise<boolean>
  readReadOnlyFolders(conversationId: string): Promise<readonly string[]>
  inspectReadOnlyFolders(conversationId: string): Promise<{ paths: string[]; changed: boolean }>
  acquireAccess(conversationId: string, choice: Access,
    expectedHostLoopback: boolean): Promise<RepositoryLease>
}
export type WorkspaceRepositoryPorts = {
  readWorkspaceRepositoryConfig(configPath: string): Promise<{ workspaceRoot: string }>
  /** One repository/permission owner for both metadata RPC and Tool Dispatcher. */
  repository: RepositoryStore
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const failure = (operation: string, message: string): never => {
  throw { source: "chat_workspace", operation, type: "configuration_error",
    message, data: [], causes: [] }
}

export async function createWorkspaceToolPolicyOwner(options: {
  workspaceConfigPath: string
  runtimeConfigPath: string
  /** Same installed multi-call image owns native file-lock and Tool Dispatcher. */
  nativeExecutable: string
  mcp?: { endpoint: string; address: string }
  terminalDelta?: { endpoint: string; address: string }
}, ports: WorkspaceRepositoryPorts) {
  if (!ports || typeof ports.readWorkspaceRepositoryConfig !== "function"
    || !ports.repository)
    failure("tool_policy", "Chat Workspace repository capability ports are required")
  const runtimePath = resolve(options.runtimeConfigPath)
  const configPath = resolve(options.workspaceConfigPath)
  if (!isAbsolute(options.nativeExecutable))
    failure("tool_policy", "Chat Workspace needs its explicitly installed native executable")
  const config = await ports.readWorkspaceRepositoryConfig(configPath)
  const store = ports.repository
  const sameRoot = process.platform === "win32"
    ? resolve(config.workspaceRoot).toLowerCase() === resolve(store.workspaceRoot).toLowerCase()
    : resolve(config.workspaceRoot) === resolve(store.workspaceRoot)
  if (!sameRoot)
    failure("tool_policy", "Workspace tool policy must use the bootstrapped repository owner")
    const parsed: unknown = parse(await readFile(runtimePath, "utf8"))
    const document = object(parsed) ? parsed :
      failure("tool_policy", "Chat Workspace runtime config must be an object")
    if (document.version !== 2 || !object(document.runtime) || !object(document.permissions))
      failure("tool_policy", "Chat Workspace requires runtimev2.toml version 2")
    const runtime = object(document.runtime) ? document.runtime :
      failure("tool_policy", "Missing runtime tool configuration")
    const permissions = object(document.permissions) ? document.permissions :
      failure("tool_policy", "Missing runtime permission choices")
    const networks = permissions.network_access
    if (!Array.isArray(networks)
      || !networks.length
      || !networks.every((value: unknown) =>
        value === "none" || value === "internet_client"))
      failure("tool_policy", "Trusted runtime network choices are invalid")
    const choices: Access[] = (networks as Array<"none" | "internet_client">).map(network => ({
      id: network as "none" | "internet_client", network_access: network as "none" | "internet_client",
      filesystem_access: "read_write",
    }))
    const parseDefinitions = async (entry: unknown, where: string): Promise<unknown[]> => {
      const catalog = object(entry) ? entry : failure("tool_policy", "Missing tool catalog object")
      if (typeof catalog.path !== "string" || !catalog.path.trim())
        failure("tool_policy", "Missing native tool catalog path at " + where)
      const path = resolve(dirname(runtimePath), catalog.path as string)
      const value: unknown = JSON.parse(await readFile(path, "utf8"))
      if (!Array.isArray(value) || value.some(item => !object(item)
        || item.type !== "function" || !object(item.function)
        || typeof item.function.name !== "string" || !object(item.function.parameters)))
        failure("tool_policy", "Native tool definitions are invalid at " + where)
      return value as unknown[]
    }
    const base = await parseDefinitions(runtime.tool_definitions, "runtime.tool_definitions")
    const groups: Record<string, unknown[]> = {}
    if (runtime.tool_groups !== undefined) {
      const configuredGroups = object(runtime.tool_groups) ? runtime.tool_groups :
        failure("tool_policy", "Runtime tool groups must be a table")
      for (const [group, entry] of Object.entries(configuredGroups)) {
        if (!/^[a-z][a-z0-9_]*$/.test(group))
          failure("tool_policy", "Invalid trusted tool group name")
        groups[group] = await parseDefinitions(entry, "runtime.tool_groups." + group)
      }
    }
    const allDefinitions = [...base, ...Object.values(groups).flat()]
    const names = allDefinitions.map(item =>
      (item as { function: { name: string } }).function.name)
    if (new Set(names).size !== names.length)
      failure("tool_policy", "Duplicate tool names across trusted Workspace catalog")
    const timeout = runtime.tool_result_timeout_ms
    if (typeof timeout !== "number" || !Number.isInteger(timeout)
      || timeout !== -1 && timeout <= 0)
      failure("tool_policy", "Invalid Tool Dispatcher timeout")
    const active = new Map<string, string>()
    const acquiring = new Map<string, Promise<void>>()
    return {
      /** Read the same native handle that guards an active Send. The separate
       * Workspace service must not open a second Windows file handle while
       * this process owns the exclusive repo.json lease. */
      async readActiveRepository(conversationId: string, operation: string):
        Promise<{ active: boolean; value?: unknown }> {
        // An acquisition may have won CreateFileW but not yet registered its
        // Send lease. Wait for that exact local acquisition, never poll/retry
        // another native open or weaken Windows sharing rules.
        await acquiring.get(conversationId)
        if (![...active.values()].includes(conversationId)) return { active: false }
        switch (operation) {
          case "readAccess": return { active: true, value: await store.readAccess(conversationId, choices) }
          case "readFilesystemMode": return { active: true, value: await store.readFilesystemMode(conversationId) }
          case "readHostLoopback": return { active: true, value: await store.readHostLoopback(conversationId) }
          case "readReadOnlyFolders": return { active: true, value: await store.readReadOnlyFolders(conversationId) }
          case "inspectReadOnlyFolders": return { active: true, value: await store.inspectReadOnlyFolders(conversationId) }
          default: return failure("tool_policy_read", "Unsupported live repository read")
        }
      },
      async resolvePolicy(conversationId: string, sendId: string):
        Promise<{ policy: ToolPolicy; release(): Promise<void> }> {
        const key = JSON.stringify([conversationId, sendId])
        if ([...active.values()].includes(conversationId) || acquiring.has(conversationId))
          failure("tool_policy", "The conversation already owns or is acquiring a native repository lease")
        let finishAcquiring!: () => void
        const acquired = new Promise<void>(done => { finishAcquiring = done })
        acquiring.set(conversationId, acquired)
        try {
        const link = store.get(conversationId)
        const repositoryPath = link?.repositoryPath ??
          failure("tool_policy", "Chat Workspace has no repository for this conversation")
        // Each accessor uses Workspace's canonical native-file-lock reader,
        // never Root's history DB or a guessed repo.json path.
        const selected = await store.readAccess(conversationId, choices)
        const mode = await store.readFilesystemMode(conversationId)
        const loopback = await store.readHostLoopback(conversationId)
        const folders = await store.readReadOnlyFolders(conversationId)
        const lease = await store.acquireAccess(conversationId, selected, loopback)
        active.set(key, conversationId)
        try {
          return {
            policy: {
              workspace_path: repositoryPath,
              runtime_path: runtimePath,
              network_access: lease.network_access,
              host_loopback: lease.host_loopback,
              workspace_read_only: mode === "workspace_ro_ask",
              // Workspace-local UX/permission mode. Never a native Session
              // field or a model-supplied grant. Used for auto access requests.
              workspace_mode: mode,
              write_paths: [],
              filesystem_permissions: folders.map(path => ({ path, access: "read_only" })),
              tool_definitions: allDefinitions,
              tool_groups: groups,
              tool_result_timeout_ms: timeout === -1 ? 4294967295 : timeout,
              terminal_owner_id: conversationId,
              conversation_id: conversationId,
              terminal_delta_endpoint: options.terminalDelta?.endpoint ?? "",
              terminal_delta_address: options.terminalDelta?.address ?? "",
              mcp_endpoint: options.mcp?.endpoint ?? "",
              mcp_address: options.mcp?.address ?? "",
            },
            async release() {
              if (active.get(key) !== conversationId) return
              try { await lease.close() }
              finally { active.delete(key) }
            },
          }
        } catch (cause) {
          active.delete(key)
          await lease.close()
          throw cause
        }
        } finally {
          acquiring.delete(conversationId)
          finishAcquiring()
        }
      },
      async close() {
        if (active.size || acquiring.size)
          failure("tool_policy", "Cannot close Workspace repository with live dispatchers")
      },
    }
}
