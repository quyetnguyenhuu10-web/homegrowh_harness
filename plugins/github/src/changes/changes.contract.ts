import type { GitOverviewSummary } from "../i18n/overview.contract.js"
import type { ExplorerClient } from "../explorer/types.js"

/** Stable prop contract for the lazily mounted Git comparison view. */
export type GitHubChangesProps = {
  explorer: ExplorerClient
  showInlineErrors?: boolean
  onMount?: () => void
  onSummary?: (summary: GitOverviewSummary) => void
}
