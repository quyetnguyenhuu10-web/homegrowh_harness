import type { TuiError } from "../../error.contract.js";

export type CancelRenderPayload =
  | { status: "running" }
  | { status: "completed" }
  | { status: "failed"; error: TuiError }

