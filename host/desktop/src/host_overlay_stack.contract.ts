/** Host-owned presentation overlay policy, independent of extensions/plugins. */
export type HostOverlayDismissReason = "escape" | "superseded"

export type HostOverlayRegistration = {
  id: string
  layer: number
  group?: string
  /** A child popup closes when its owning Host panel is deactivated. */
  parentId?: string
  /** Optional Host-owned scope: a dock must not steal Escape from a mounted
   * plugin's editor or from an unrelated composer/popup. */
  acceptEscape?(event: KeyboardEvent): boolean
  onDismiss(reason: HostOverlayDismissReason): void
}

export type HostOverlayHandle = {
  activate(): void
  deactivate(): void
  destroy(): void
  isActive(): boolean
  isTopmost(): boolean
}

export type HostOverlayStack = {
  register(registration: HostOverlayRegistration): HostOverlayHandle
  dismissTopmost(reason?: HostOverlayDismissReason): boolean
  destroy(): void
}

export type HostOverlayKeyboardTarget = {
  addEventListener(type: string, listener: EventListener,
    options?: boolean | AddEventListenerOptions): void
  removeEventListener(type: string, listener: EventListener,
    options?: boolean | EventListenerOptions): void
}
