export type TerminalAction = "run" | "write" | "manager" | "status" | "list" | "resize" | "kill"

/** Pure model/result snapshot; there is no terminal process or mutable state in the UI. */
export type TerminalRenderPayload = {
  action: string
  arguments: Record<string, unknown>
  result: Record<string, unknown> | null
  success: boolean
  /** Command-owned immutable output snapshot; original ANSI bytes preserved in DB. */
  stream?: { ansiBase64: string; completed: boolean }
  failureMessage?: string
  error?: TuiError
}
import type { TuiError } from "../../error.contract.js";
