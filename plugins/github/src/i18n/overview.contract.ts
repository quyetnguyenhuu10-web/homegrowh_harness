/** Data-only Git Overview publication contract.
 * The extension publishes only a diff count or localized progress notice.
 * The Desktop Host receives this structurally compatible payload through its
 * existing EmbeddedViewContext callback, without exposing Host implementation
 * modules to the independent Git review and panel renderer operations. */
export type GitOverviewSummary = {
  state: "ready"
  kind: "diff"
  additions: number
  deletions: number
  detail?: string
} | {
  state: "loading" | "unavailable" | "error"
  message: string
  localizations?: Partial<Record<"vi" | "en", string>>
}
