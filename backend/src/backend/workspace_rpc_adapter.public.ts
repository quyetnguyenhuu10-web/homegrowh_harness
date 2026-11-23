/** Root application adapter for the independently owned Chat Workspace
 * metadata and model service. The immutable list and model projections are
 * only last-confirmed snapshots; writes, validation, leases and transactions
 * execute in the Workspace child, never here. */
import type { WorkspaceBackendRpc } from "./workspace_rpc.contract.js"
import type { Access, ActiveModelSelection, ExtensionModelRegistration, Model, HostEvent, Conversation } from
  "@hh/desktop-protocol/types"
import type { PluginHandle } from "@hh/desktop-session"
import { error } from "@hh/desktop-protocol"
import type { DesktopConfig } from "./config.contract.js"
import type { ConversationOwner } from "./host.owner.contract.js"

/** Structural wire port for Root's already-confirmed Workspace snapshots.
 * Source-boundary rules prohibit a Public→Public type import from Host.
 * Every method other than get/list is forwarded, never implemented as policy. */
type RepositoryLink = { conversationId: string; repositoryPath: string; repositoryFile: string;
  modelDirectory: string; chat_vendor?: { extension_id: string } }
type WorkspaceRepositoryPort = {
  list(): readonly RepositoryLink[]
  get(id: string): RepositoryLink | null
  readActiveModel(id: string): Promise<ActiveModelSelection | null>
  writeActiveModel(id: string, selection: ActiveModelSelection): Promise<void>
  close(): void
}

type Link = ReturnType<WorkspaceRepositoryPort["get"]> & object
type ModelSnapshot = {
  models: Model[]
  staticModels: Model[]
  modelCatalogToken: string
  modelCatalogRevision: number
  activeModelId: string
  extensionModels?: Array<{ extensionId: string; model: ExtensionModelRegistration }>
}
export type WorkspaceBoot = {
  dbPath: string
  links: Link[]
  selectedId: string
  /** Complete navigation projection composed in Chat, never by Root. */
  conversations: Conversation[]
  collapsedRepositories: string[]
  accessOptions: Access[]
  model: ModelSnapshot
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const invalid = (operation: string, detail: string): never =>
  { throw error(operation, "Workspace RPC returned invalid " + detail) }
const list = <T>(value: unknown, operation: string): T[] =>
  Array.isArray(value) ? value as T[] : invalid(operation, "snapshot array")
const text = (value: unknown, operation: string): string =>
  typeof value === "string" && !!value ? value : invalid(operation, "snapshot string")
const checkedLink = (value: unknown): Link => {
  if (!record(value) || typeof value.conversationId !== "string"
    || typeof value.repositoryPath !== "string"
    || typeof value.repositoryFile !== "string" || typeof value.modelDirectory !== "string")
    invalid("workspace_snapshot", "repository link")
  return structuredClone(value) as Link
}
const checkedModel = (value: unknown): ModelSnapshot => {
  if (!record(value) || !Array.isArray(value.models) || !Array.isArray(value.staticModels)
    || typeof value.modelCatalogToken !== "string"
    || !Number.isInteger(value.modelCatalogRevision)
    || typeof value.activeModelId !== "string")
    invalid("workspace_snapshot", "model catalog")
  return structuredClone(value) as ModelSnapshot
}
const checkedNavigation = (value: unknown): Conversation[] => {
  const rows = list<unknown>(value, "navigation")
  const ids = new Set<string>()
  const conversations: Conversation[] = []
  for (const entry of rows) {
    if (!record(entry)) invalid("navigation", "Chat-owned conversation record")
    const row = entry as Record<string, unknown>
    if (typeof row.id !== "string" || !row.id
      || typeof row.title !== "string" || !row.title.trim()
      || typeof row.repositoryPath !== "string" || !row.repositoryPath
      || ids.has(row.id)
      || row.chat_vendor !== undefined && (!record(row.chat_vendor)
        || typeof row.chat_vendor.extension_id !== "string"
        || !row.chat_vendor.extension_id))
      invalid("navigation", "Chat-owned conversation record")
    const valid = row as { id: string; title: string; repositoryPath: string;
      chat_vendor?: { extension_id: string } }
    ids.add(valid.id)
    conversations.push({ id: valid.id, title: valid.title, repositoryPath: valid.repositoryPath,
      ...(valid.chat_vendor ? { chat_vendor: { extension_id: valid.chat_vendor.extension_id } } : {}) })
  }
  return conversations
}

export function createWorkspaceRpcAdapters(rpc: WorkspaceBackendRpc, bootstrap: WorkspaceBoot,
  onModelCatalog: (event: { type: "model_catalog"; models: Model[];
    revision: number; modelCatalogToken: string }) => void) {
  let links = Object.freeze(list<unknown>(bootstrap.links, "workspace_bootstrap").map(checkedLink))
  let navigation = Object.freeze(checkedNavigation(bootstrap.conversations))
  const checkedCollapsed = (value: unknown): string[] => {
    const paths = list<unknown>(value, "navigation")
    if (paths.length > 10000 || paths.some(path => typeof path !== "string"
      || !path || path.length > 4096 || path.includes("\0")))
      invalid("navigation", "collapsed repository paths")
    return [...new Set(paths)] as string[]
  }
  let collapsedRepositories = checkedCollapsed(bootstrap.collapsedRepositories)
  let modelSnapshot = checkedModel(bootstrap.model)
  let modelRuntimePath: string | undefined
  const modelWrites = new Map<string, Promise<void>>()
  let deliveredModelToken = modelSnapshot.modelCatalogToken
  const extensionEntries = new Map<string, { extensionId: string; model: ExtensionModelRegistration }>()
  const updateModel = (value: unknown) => {
    if (!record(value)) invalid("model_snapshot", "catalog")
    const updated = checkedModel(value)
    modelSnapshot = updated
    extensionEntries.clear()
    for (const entry of updated.extensionModels ?? []) {
      if (!record(entry) || typeof entry.extensionId !== "string"
        || !record(entry.model) || typeof entry.model.model_id !== "string")
        invalid("model_snapshot", "extension model")
      extensionEntries.set(entry.model.model_id, structuredClone(entry))
    }
  }
  updateModel(modelSnapshot)
  const updateLinks = (value: unknown) => {
    links = Object.freeze(list<unknown>(value, "workspace_snapshot").map(checkedLink))
  }
  const remote = async <T>(operation: string, args?: unknown): Promise<T> =>
    await rpc.call(operation, args) as T
  const applyWorkspaceCatalog = (value: unknown) => {
    if (!record(value) || !Array.isArray(value.links)
      || !Array.isArray(value.conversations)
      || !Array.isArray(value.collapsedRepositories))
      invalid("workspace_catalog", "complete Chat-owned repository/navigation projection")
    const projection = value as { links: unknown[]; conversations: unknown[];
      collapsedRepositories: unknown[] }
    const nextLinks = projection.links.map(checkedLink)
    const nextNavigation = checkedNavigation(projection.conversations)
    const nextCollapsed = checkedCollapsed(projection.collapsedRepositories)
    const linked = new Set(nextLinks.map(item => item.conversationId))
    if (linked.size !== nextLinks.length || nextNavigation.length !== nextLinks.length
      || nextNavigation.some(item => !linked.has(item.id)))
      invalid("workspace_catalog", "conversation identity alignment")
    links = Object.freeze(nextLinks)
    navigation = Object.freeze(nextNavigation)
    collapsedRepositories = nextCollapsed
  }
  rpc.onEvent((event, payload) => {
    if (event === "workspace_catalog") { applyWorkspaceCatalog(payload); return }
    if (event !== "model_catalog") return
    updateModel(payload)
    if (deliveredModelToken !== modelSnapshot.modelCatalogToken) {
      deliveredModelToken = modelSnapshot.modelCatalogToken
      onModelCatalog({ type: "model_catalog", models: structuredClone(modelSnapshot.models),
        revision: modelSnapshot.modelCatalogRevision,
        modelCatalogToken: modelSnapshot.modelCatalogToken })
    }
  })
  const workspaceStore: WorkspaceRepositoryPort = {
    list: () => links,
    get: id => links.find(item => item.conversationId === id) ?? null,
    readActiveModel: id => remote("repository.readActiveModel", { id }),
    writeActiveModel: (id, selection) => remote("repository.writeActiveModel", { id, selection }),
    close() { /* Root wrapper owns and awaits the private child process lifecycle. */ },
  }
  const cachedModelPlugin: PluginHandle = {
    async invoke(name, input) {
      if (name === "list_models" && input.runtime_config_path === modelRuntimePath) {
        return { value: structuredClone(modelSnapshot.staticModels), error: null }
      }
      return { value: null, error: error("model_catalog", "Root does not resolve models; Chat Backend owns the catalog") }
    },
  }
  const adapters = {
    async authorizeHostRequest(authorization: string | undefined, operation: string) {
      await remote("host.authorize", { authorization, operation })
    },
    initialSelectedId: text(bootstrap.selectedId, "workspace_bootstrap"),
    navigationSnapshot: () => navigation.map(item => ({ ...item,
      ...(item.chat_vendor ? { chat_vendor: { ...item.chat_vendor } } : {}) })),
    async refreshNavigation() {
      // Chat proactively delivers the validated projection in event order.
      // Root no longer requests navigation.snapshot from the Chat owner.
    },
    collapsedRepositories: () => [...collapsedRepositories],
    async setCollapsedRepositories(paths: string[]) {
      const next = checkedCollapsed(paths)
      const confirmed = await remote<unknown>("navigation.set_collapsed", { paths: next })
      if (confirmed !== true) invalid("navigation", "collapse persistence acknowledgement")
      collapsedRepositories = next
    },
    async createWorkspaceConversation(repositoryPath: string, conversationId = "new", extensionId?: string) {
      const result = await remote<unknown>("conversation.create", { repositoryPath, conversationId, extensionId })
      if (!record(result) || typeof result.id !== "string" || typeof result.title !== "string"
        || typeof result.directory !== "string" || typeof result.databaseFile !== "string"
        || !record(result.link))
        throw error("conversation_create", "Workspace returned invalid orchestrated conversation")
      // The Chat owner emits workspace_catalog before acknowledging this RPC.
      // Avoid a second Root-initiated repository.snapshot/navigation.snapshot.
      const link = workspaceStore.get(result.id)
      if (!link) invalid("conversation_create", "confirmed Workspace repository link")
      return { id: result.id, title: result.title,
        directory: result.directory, databaseFile: result.databaseFile, link }
    },
    async selectWorkspaceConversation(conversationId: string) {
      await remote("conversation.select", { conversationId })
    },
    async deleteWorkspaceConversation(conversationId: string) {
      const result = await remote<unknown>("conversation.delete", { conversationId })
      if (!record(result) || result.deletedId !== conversationId
        || !(result.selectedId === null || typeof result.selectedId === "string"))
        invalid("conversation_delete", "Root deletion acknowledgement")
      const selectedId = (result as { selectedId: string | null }).selectedId
      // The same ordered snapshot was applied before the mutation receipt.
      if (workspaceStore.get(conversationId))
        invalid("conversation_delete", "removed Workspace repository link")
      return { deletedId: conversationId, selectedId }
    },
    async readPermissionOptions() {
      return structuredClone(list<Access>(bootstrap.accessOptions, "workspace_bootstrap"))
    },
    async createModelCatalog(config: DesktopConfig, _plugin: PluginHandle | null, _protocols: unknown,
      _emit: (event: HostEvent) => void) {
      modelRuntimePath = config.runtimePath
      const extensionModels = {
        owns(modelId: string) { return extensionEntries.has(modelId) },
        get(modelId: string) { return extensionEntries.get(modelId)?.model },
      }
      // Only the immutable projection lives here. Every catalog mutation and
      // every validation executes in the Workspace owner over private RPC.
      return {
        extensionModels,
        modelWrites,
        bootstrapCatalog: (knownToken?: string) => ({
          ...(knownToken === modelSnapshot.modelCatalogToken ? {} : { models: modelSnapshot.models }),
          modelCatalogToken: modelSnapshot.modelCatalogToken,
          modelCatalogRevision: modelSnapshot.modelCatalogRevision,
          activeModelId: modelSnapshot.activeModelId,
        }),
        saveModel(owner: { id: string }, selection: ActiveModelSelection) {
          const previous = modelWrites.get(owner.id)
          const pending = (previous ?? Promise.resolve()).catch(() => undefined)
            .then(() => remote<void>("model.save", { owner: { id: owner.id }, selection }))
          modelWrites.set(owner.id, pending)
          void pending.finally(() => {
            if (modelWrites.get(owner.id) === pending) modelWrites.delete(owner.id)
          }).catch(() => undefined)
          return pending
        },
        openModel: (owner: ConversationOwner) =>
          remote<ActiveModelSelection>("model.open", { owner: { id: owner.id } }),
        validateModel: (owner: ConversationOwner, selection: ActiveModelSelection) =>
          remote<ActiveModelSelection>("model.validate", { owner: { id: owner.id }, selection }),
        cachedModelPlugin,
        get models() { return modelSnapshot.models },
        get activeModelId() { return modelSnapshot.activeModelId },
        get modelRevision() { return modelSnapshot.modelCatalogRevision },
        get modelCatalogToken() { return modelSnapshot.modelCatalogToken },
      }
    },
  }
  return { workspaceStore, adapters }
}
