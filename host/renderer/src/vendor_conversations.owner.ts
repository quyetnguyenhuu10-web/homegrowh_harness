import type { ChatUISnapshot, ChatUIEvent, ChatUIAction, ChatUIProps } from "@hh/desktop-protocol/types"
import type { Conversation, VendorConversationAPI, VendorConversationPresentation, VendorConversationWorkspacePort, VendorConversationSurface, Result } from "@hh/desktop-protocol/types"

/** Host grants one inline outlet per extension mount. Workspace alone owns the
 * viewport inside it; this broker never opens, creates or closes a Host tab. */
export function createVendorConversationOwner(deps: {
  request(extensionId: string, action: "create" | "list" | "query" | "repositories" | "authorize" | "title", input: object): Promise<Result>
  error(operation: string, message: string): unknown
  uiProtocol: {
    isChatUIProps(value: unknown): value is ChatUIProps
    isChatUIAction(value: unknown, props: ChatUIProps): value is ChatUIAction
  }
  publishUI?(extensionId: string, snapshots: ChatUISnapshot[]): void
  publishTabTitle?(extensionId: string, title: string): void
  /** Host captures the visible selection intent before an asynchronous open. */
  captureSelection?(extensionId: string, conversation: Conversation): (() => void) | undefined
}) {
  const { isChatUIProps, isChatUIAction } = deps.uiProtocol
  let nextUIInstance = 0
  let workspace: VendorConversationWorkspacePort | undefined
  let catalog = new Map<string, Conversation>()
  let catalogReady = false
  let repositories: { path: string; name: string }[] = []
  const scopes = new Map<string, {
    open(conversation: Conversation): Promise<void>
    refreshTitle(): void
    refreshConversations(): void
    refreshRepositories(): void
    action(event: ChatUIEvent): void
    clearUI(): void
  }>()
  const listeners = new Set<() => void>()
  const changed = (conversations?: Conversation[]) => {
    if (conversations) {
      // Same authoritative source as Chat Workspace's vendor "repositories"
      // request. A change to a chat title must not republish the repo canvas.
      const paths = [...new Set(conversations.map(value => value.repositoryPath))].sort((a, b) => a.localeCompare(b))
      const nextRepositories = paths.map(path => ({ path,
        name: path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path }))
      const repositoriesChanged = !catalogReady || nextRepositories.length !== repositories.length
        || nextRepositories.some((value, index) => value.path !== repositories[index]?.path
          || value.name !== repositories[index]?.name)
      catalog = new Map(conversations.map(value => [value.id, value]))
      catalogReady = true
      repositories = nextRepositories
      for (const scope of scopes.values()) {
        scope.refreshTitle()
        scope.refreshConversations()
        if (repositoriesChanged) scope.refreshRepositories()
      }
    }
    for (const listener of listeners) listener()
  }
  const requireWorkspace = () => {
    if (!workspace) throw deps.error("vendor_conversation", "Chat Workspace is not mounted")
    return workspace
  }
  const request = async (id: string, action: "create" | "list" | "query" | "repositories" | "authorize" | "title", input: object) => {
    const result = await deps.request(id, action, input)
    if (result.error) throw result.error
    return result.value
  }
  return {
    register(port: VendorConversationWorkspacePort) {
      if (workspace) throw deps.error("vendor_conversation", "Workspace delegate already registered")
      workspace = port
      return () => { if (workspace === port) workspace = undefined }
    },
    async open(conversation: Conversation) {
      const scope = scopes.get(conversation.chat_vendor?.extension_id ?? "")
      if (!scope) throw deps.error("vendor_conversation", "The vendor's inline panel is unavailable")
      await scope.open(conversation)
    },
    dispatchUI(id: string, event: ChatUIEvent) { scopes.get(id)?.action(event) },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: changed,
    scope(id: string, initialConversationId: string | undefined, allocate: () => VendorConversationSurface,
      present: (mode: VendorConversationPresentation) => void = () => {}): { api: VendorConversationAPI; dispose(): void } {
      let live = true, revision = 0, titleRevision = 0
      let surface: VendorConversationSurface | undefined
      let current: string | undefined
      const ui = new Map<string, { snapshot: ChatUISnapshot; onAction(action: ChatUIAction): void }>()
      const publishUI = () => deps.publishUI?.(id, structuredClone([...ui.values()].map(value => value.snapshot)))
      const titleListeners = new Set<(value: { conversationId: string; title: string }) => void>()
      const conversationListeners = new Set<(values: Conversation[]) => void>()
      const repositoryListeners = new Set<(values: { path: string; name: string }[]) => void>()
      const conversationSnapshot = () => structuredClone([...catalog.values()].filter(value => value.chat_vendor?.extension_id === id))
      const repositorySnapshot = () => structuredClone(repositories)
      const snapshot = () => {
        const value = current ? catalog.get(current) : undefined
        return value?.chat_vendor?.extension_id === id ? { conversationId: value.id, title: value.title } : undefined
      }
      const checked = () => { if (!live || scopes.get(id) !== scope) throw deps.error("vendor_conversation", "Extension capability has been disposed") }
      // Workspace owns title truth. The mount owns its replay buffer/listeners;
      // extensions explicitly consume snapshots, just like active-repo buffers.
      const fetchTitle = async (conversationId: string) => {
        const intent = revision
        const titleIntent = current === conversationId ? ++titleRevision : null
        const cached = snapshot()
        const value = cached?.conversationId === conversationId ? cached.title
          : await request(id, "title", { conversationId })
        checked()
        if (typeof value !== "string" || !value.trim())
          throw deps.error("vendor_conversation", "Chat Workspace returned an invalid title")
        if (current === conversationId && intent === revision && titleIntent === titleRevision)
          deps.publishTabTitle?.(id, value)
        return value
      }
      const scope = { async open(conversation: Conversation) {
        checked()
        if (conversation.chat_vendor?.extension_id !== id)
          throw deps.error("vendor_conversation", "Conversation does not match the inline panel vendor")
        surface ??= allocate()
        if (surface.extensionId !== id) throw deps.error("vendor_conversation", "Invalid Host inline outlet grant")
        const intent = ++revision
        const commitSelection = deps.captureSelection?.(id, conversation)
        await requireWorkspace().open(conversation, surface)
        if (live && revision === intent) {
          current = conversation.id
          ++titleRevision
          deps.publishTabTitle?.(id, conversation.title)
          scope.refreshTitle()
          commitSelection?.()
        }
      }, refreshTitle() {
        if (!live || scopes.get(id) !== scope || !current) return
        const value = snapshot()
        if (!value) return
        ++titleRevision // invalidate lookups started before this snapshot
        for (const listener of titleListeners) listener(value)
      }, refreshConversations() {
        if (!live || scopes.get(id) !== scope || !catalogReady) return
        for (const listener of conversationListeners) listener(conversationSnapshot())
      }, refreshRepositories() {
        if (!live || scopes.get(id) !== scope || !catalogReady) return
        for (const listener of repositoryListeners) listener(repositorySnapshot())
      }, action(event: ChatUIEvent) {
        if (!live || scopes.get(id) !== scope) return
        const entry = ui.get(event.id)
        if (entry && entry.snapshot.instanceId === event.instanceId && isChatUIAction(event.intent, entry.snapshot.props))
          entry.onAction(event.intent)
      }, clearUI() { ui.clear(); publishUI() } }
      scopes.get(id)?.clearUI()
      scopes.set(id, scope)
      return {
        api: {
          initialConversationId,
          ui: { mount(input) {
            checked()
            if (!input || typeof input.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.id)
              || input.placement !== "chat.overlay" || input.component !== "mode-pill"
              || !isChatUIProps(input.props) || typeof input.onAction !== "function" || ui.has(input.id) || ui.size >= 8)
              throw deps.error("chat_ui_mount", "Invalid or duplicate chat UI contribution")
            const entry = { snapshot: { id: input.id, placement: input.placement, component: input.component,
              props: structuredClone(input.props), instanceId: String(++nextUIInstance) }, onAction: input.onAction }
            ui.set(input.id, entry); publishUI()
            let disposed = false
            return {
              update(props) {
                checked()
                if (disposed || ui.get(input.id) !== entry) throw deps.error("chat_ui_update", "Chat UI lease is disposed")
                if (!isChatUIProps(props)) throw deps.error("chat_ui_update", "Invalid chat UI props")
                entry.snapshot.props = structuredClone(props); publishUI()
              },
              dispose() {
                if (disposed) return
                disposed = true
                if (ui.get(input.id) === entry) { ui.delete(input.id); if (scopes.get(id) === scope) publishUI() }
              },
            }
          } },
          async create(input) { checked(); return await request(id, "create", input) as { conversationId: string } },
          async list(input) { checked(); return await request(id, "list", input) as Conversation[] },
          async repositories() { checked(); return await request(id, "repositories", {}) as { path: string; name: string }[] },
          async query(input = {}) {
            checked()
            if (input.extensionId !== undefined && input.extensionId !== id)
              throw deps.error("vendor_conversation", "Extension cannot query another vendor")
            return await request(id, "query", input.repositoryPath === undefined ? {} : { repositoryPath: input.repositoryPath }) as Conversation[]
          },
          subscribeConversations(listener) {
            checked()
            if (typeof listener !== "function") throw deps.error("vendor_conversation", "Invalid conversation listener")
            conversationListeners.add(listener)
            if (catalogReady) listener(conversationSnapshot())
            return () => { conversationListeners.delete(listener) }
          },
          subscribeRepositories(listener) {
            checked()
            if (typeof listener !== "function") throw deps.error("vendor_conversation", "Invalid repository listener")
            repositoryListeners.add(listener)
            if (catalogReady) listener(repositorySnapshot())
            return () => { repositoryListeners.delete(listener) }
          },
          async getTitle(input) {
            checked()
            if (!input || typeof input.conversationId !== "string" || !input.conversationId)
              throw deps.error("vendor_conversation", "Invalid conversation identity")
            return await fetchTitle(input.conversationId)
          },
          subscribeTitles(listener) {
            checked()
            if (typeof listener !== "function") throw deps.error("vendor_conversation", "Invalid title listener")
            titleListeners.add(listener)
            const value = snapshot()
            if (value) listener(value)
            return () => { titleListeners.delete(listener) }
          },
          setPresentation(mode) {
            checked()
            if (mode !== "chat" && mode !== "overlay")
              throw deps.error("vendor_conversation", "Invalid extension presentation")
            present(mode)
          },
          async open(input) {
            checked()
            if (input.target !== "extension_panel") throw deps.error("vendor_conversation", "Invalid panel target")
            const conversation = await request(id, "authorize", { conversationId: input.conversationId }) as Conversation
            checked(); await scope.open(conversation)
          },
          async close(input) {
            checked(); await request(id, "authorize", input); checked()
            if (surface && current === input.conversationId) {
              ++revision; requireWorkspace().close(surface.surfaceId, input.conversationId); current = undefined
            }
          },
        },
        dispose() {
          if (!live) return
          live = false; ++revision
          titleListeners.clear()
          conversationListeners.clear()
          repositoryListeners.clear()
          // Release only presentation. Never Cancel or close a Session/runtime.
          if (surface) workspace?.close(surface.surfaceId)
          if (scopes.get(id) === scope) { scope.clearUI(); scopes.delete(id) }
        },
      }
    },
  }
}
