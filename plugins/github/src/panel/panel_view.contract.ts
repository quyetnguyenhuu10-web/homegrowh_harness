import type { GitOverviewSummary } from "../i18n/overview.contract.js"

/** Browser launch adapters consume only the renderer's input contract. The
 * Public panel owner supplies the sole GitPanel implementation at composition. */
export type GitPanelProps = {
  setLayoutMode(mode: "split" | "fallback"): void
  onReady?: () => void
  onInitialStatus?: () => void
  publishOverview?: (summary: GitOverviewSummary) => void
}
