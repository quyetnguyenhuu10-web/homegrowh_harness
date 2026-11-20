/** A declaration-only lifecycle port, independent of any request protocol.
 * The respective Public owner supplies its canonical event union. */
export type ChatWorkspaceServer<Event> = {
  readonly url: string
  /** Optional, independently authenticated LAN renderer URL. */
  readonly remoteUrl?: string
  emit(event: Event): void
  close(): Promise<void>
}
