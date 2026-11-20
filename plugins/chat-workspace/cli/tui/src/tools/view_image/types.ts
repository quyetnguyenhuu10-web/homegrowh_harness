import type { TuiError } from "../../error.contract.js";

export type ViewImageRenderPayload = {
  source: string
  sourceKind: "path" | "url"
  image: { asset_id: string; mime_type: string; size_bytes: number } | null
  success: boolean
  failureMessage?: string
  error?: TuiError
}

