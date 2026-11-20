import type { HostOverlayStack } from "./host_overlay_stack.contract.js"

/** The extension catalog UI consumes these views through a bounded Host port.
 * The actual contribution owner retains DOM identity, parking, mount, and
 * disposal authority; this is a declaration-only description of its inputs. */
// Structural port projections only; Desktop Protocol retains authoritative
// wire validation and the page identity/lifecycle implementation.
type WorkspacePage = { id: string; title: string }
type WorkspacePageCommand = { action: "activate" | "close"; tabKey: number; pageId: string; slotId: string }
export type WorkspaceContributionViews<Overview> = {
  clear(): void
  park(): boolean
  restore(extensionId: string, placeholder: HTMLElement): HTMLElement | null
  disposeRetained(extensionId?: string): void
  isRetained(extensionId: string): boolean
  ownsView(extensionId: string): boolean
  lifecycleOf(extensionId: string): "retain" | "dispose" | undefined
  tabModeOf(extensionId: string): "independent" | undefined
  switchLifecycle(): "retain" | "dispose"
  current(): string | null
  mount(extensionId: string, assetUrl: string, scriptName: string, styleName: string,
    overview?: Overview): Promise<void>
}

/** The workspace lists only display/activation fields. Installation records
 * and executable declarations remain private to the Host catalog owner. */
export type WorkspaceCatalogEntry<Overview extends { label: string }> = {
  id: string; name: string; version: string; description: string; location: string
  icon: string; iconUrl?: string; installed: boolean; view: string; capability: string
  builtIn?: boolean; searchFallback?: boolean; startup?: "retain"
  switchLifecycle?: "retain" | "dispose"; tabMode?: "independent"
  overview?: Overview
}

/** The Public Host composes the three independent DOM owners. The workspace
 * owner receives factories, not imports of notifications or tab state. Both
 * factories are invoked in their original order inside workspace creation. */
export type WorkspaceTabOptions = {
  icon(name: string, iconUrl?: string): Element
  open(id: string, tabKey: number): void
  home(): void
  refresh(): void
  close(id: string): void
  lifecycleOf?(id: string): "dispose" | "retain" | undefined
  tabModeOf?(id: string): "independent" | undefined
  searchSubmit(id: string, key: number, query: string): void
  searchActivate(id: string, key: number, url?: string): void
  searchClose(id: string, key: number): void
  searchHistory?: { list(): Promise<string[]>; remember(query: string): Promise<string[]> }
  overlays?: HostOverlayStack
  overlayLayer?: number
  onHistoryError?(cause: unknown): void
  pageActivated?(): void
}

export type WorkspaceTabHandle<Overview extends { label: string }> = {
  home: HTMLElement
  hidePages(): void
  hasActivePage(): boolean
  registerPages(ownerId: string, receive: (command: WorkspacePageCommand) => void): () => void
  openPage(ownerId: string, page: WorkspacePage): void
  updatePage(ownerId: string, page: WorkspacePage): void
  closePage(ownerId: string, pageId: string): void
  openNewPage(id: string): boolean
  activeExtensionPage(id: string): { key: number; url?: string } | null
  activeBrowserPage(id: string): { key: number; url?: string } | null
  isActiveTab(key: number): boolean
  reopen(): void
  dispose(): void
  update(entries: WorkspaceCatalogEntry<Overview>[]): void
  select(id: string | null, requestedTabKey?: number): void
}

export type WorkspaceNotificationHandle = {
  show(cause: unknown): void
  showStatus(summary: string, raw: string, status: "error" | "warning" | "success", persistent?: boolean): number
  clear(id?: number): void
  dispose(): void
}

export type WorkspaceCompositionPorts<Overview extends { label: string }> = {
  createTabs(options: WorkspaceTabOptions): WorkspaceTabHandle<Overview>
  createNotifications(content: HTMLElement, copyRaw: (raw: string) => Promise<void>): WorkspaceNotificationHandle
  extensionStoreId: string
  /** Injected only by Host Public. No plugin may register with this stack. */
  overlays?: HostOverlayStack
  overlayLayers?: { catalogMenu: number; tabSearchHistory: number }
}
