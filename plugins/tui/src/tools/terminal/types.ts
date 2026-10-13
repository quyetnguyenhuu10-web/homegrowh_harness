export type TerminalAction = "run" | "write" | "read" | "status" | "list" | "resize" | "kill"

/** Pure model/result snapshot; there is no terminal process or mutable state in the UI. */
export type TerminalRenderPayload = {
  action: string
  arguments: Record<string, unknown>
  result: Record<string, unknown> | null
  success: boolean
  failureMessage?: string
}
