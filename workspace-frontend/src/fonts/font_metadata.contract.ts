/** The Workspace's durable content-addressed font manifest.
 * This is the schema stored in chat-workspace-ui.json and returned by the
 * owner's font transport. The Desktop wire protocol merely projects it.
 * Keeping storage contracts in the storage owner makes them independent of
 * renderer/Host protocol implementation and its package export graph.
 */
export type FontMetadata = {
  id: string
  family: string
  name: string
  format: "ttf" | "otf" | "woff" | "woff2"
  size: number
}

/** Text settings persisted by this same owner, independently of renderer DTOs. */
export type SavedTextAppearance = Record<
  "ai" | "user" | "tool" | "repository" | "conversation",
  { fontFamily: string; color: string }
>
