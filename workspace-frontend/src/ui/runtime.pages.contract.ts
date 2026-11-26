import type { Dispatch, SetStateAction } from "react"

/** One renderer-owned Send ledger shared by all independent SDK viewports. */
export type WorkspacePageState<SendOwner, SendInput> = {
  sendOwner: SendOwner
  recoveredSends: Record<string, { revision: number; input: SendInput }>
  setRecoveredSends: Dispatch<SetStateAction<WorkspacePageState<SendOwner, SendInput>["recoveredSends"]>>
  report(cause: unknown): void
  /** Synchronous presentation ownership: one conversation occupies one surface. */
  claimPrimary(conversation: { id: string; title: string }): void
  openSidebar(conversation: { id: string; title: string }): void
}
