import type { HostOverlayStack } from "./host_overlay_stack.contract.js"
import type { ExtensionSurface } from "./extension_surface.contract.js"
import type { ExtensionTabInfo } from "./extension_presentation.shared_leaf.js"
export const EXTENSION_STORE_ID="extensions"

/** The extension catalog UI consumes these views through a bounded Host port.
 * The actual contribution owner retains DOM identity, parking, mount, and
 * disposal authority; this is a declaration-only description of its inputs. */
// Structural port projections only; Desktop Protocol retains authoritative
// wire validation and the page identity/lifecycle implementation.
type WorkspacePage = { id: string; title: string }
type WorkspacePageCommand = { action: "activate" | "close"; tabKey: number; pageId: string; slotId: string }
export type WorkspaceSurfaceViews = {
  clear(): void
  park(): boolean
  restore(extensionId: string, placeholder: HTMLElement, tabKey?: number): HTMLElement | null
  disposeRetained(extensionId?: string, tabKey?: number): void
  isRetained(extensionId: string, tabKey?: number): boolean
  ownsView(extensionId: string): boolean
  lifecycleOf(extensionId: string): "retain" | "dispose" | undefined
  switchLifecycle(): "retain" | "dispose"
  current(): string | null
  currentKey(): number | undefined
  currentSurface(): ExtensionSurface | undefined
  surfaceOf(extensionId: string, tabKey?: number): ExtensionSurface | undefined
  contextOf(extensionId: string, tabKey?: number): string | undefined
  mount(extensionId: string, surface: ExtensionSurface, slot: HTMLElement,
    options: {tabKey?: number; lifecycle: "retain" | "dispose"; context: string}): Promise<void>
  dispose(): void
  navigateBrowser?(tabKey:number,query:string):Promise<boolean>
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

export type WorkspaceTabHandle = {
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
  update(entries: ExtensionTabInfo[]): void
  select(id: string | null, requestedTabKey?: number): void
}

export type WorkspaceNotificationHandle = {
  show(cause: unknown): void
  showStatus(summary: string, raw: string, status: "error" | "warning" | "success", persistent?: boolean): number
  clear(id?: number): void
  dispose(): void
}

export type WorkspaceCompositionPorts = {
  createTabs(options: WorkspaceTabOptions): WorkspaceTabHandle
  createNotifications(content: HTMLElement, copyRaw: (raw: string) => Promise<void>): WorkspaceNotificationHandle

  /** Injected only by Host Public. No plugin may register with this stack. */
  overlays?: HostOverlayStack
  overlayLayers?: { catalogMenu: number; tabSearchHistory: number }
}
