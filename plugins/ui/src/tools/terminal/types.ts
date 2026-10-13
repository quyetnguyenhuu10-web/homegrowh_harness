export type TerminalAction = "run" | "write" | "read" | "status" | "resize" | "kill"
export type TerminalRenderPayload = {
  action: string
  arguments: Record<string, unknown>
  result: Record<string, unknown> | null
  success: boolean
  failureMessage?: string
}
