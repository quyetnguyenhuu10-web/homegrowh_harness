import type { TuiError } from "../../error.js"

export type CancelRenderPayload =
  | { status: "running" }
  | { status: "completed" }
  | { status: "failed"; error: TuiError }

