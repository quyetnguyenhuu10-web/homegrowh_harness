import type { GitOverviewSummary } from "../i18n/overview.contract.js"

/** What the Git boot adapter actually reads from the Host mount callback.
 * Host may provide more fields; Git does not need to know Desktop's mutable
 * panel/request protocol to paint its skeleton and publish Overview data. */
export type GitPanelMountContext = {
  runtimeId: string
  assetBase: string
  publishOverview?: (summary: GitOverviewSummary) => void
}

/** Browser Public owns the language factory; the lightweight Git mount
 * adapter consumes only its DOM and locale notifications. */
export type GitPanelLanguage = {
  language: { setLocale(value: "vi" | "en"): void }
  translate(key: string): string
  attach(root: Element): () => void
}
