import type { ChatContextUsage } from "../chat_container/types.js"

/** Only validates the incoming Hub context envelope; policy remains with Host. */
export function isTuiContext(value: unknown): value is ChatContextUsage {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && ("used" in value) && (value.used === null || typeof value.used === "number")
    && ("limit" in value) && typeof value.limit === "number"
}
