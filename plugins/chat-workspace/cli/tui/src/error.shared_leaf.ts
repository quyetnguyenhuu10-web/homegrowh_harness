// @shared-leaf-reason: Independent menu-data and model-catalog validation leaves need
// the same stateless native-compatible six-field error factory at their own
// validation boundaries; Public component callers also use it directly.
// @shared-leaf-alternatives: Depending on the legacy error.ts leaf crosses
// private ownership; duplicating the factory risks different source/data/causes
// fields, while threading the error constructor through Public component props
// changes their API and error timing.
import type { TuiError } from "./error.contract.js"

export function tuiError(operation: string, message: string, data: unknown[] = []): TuiError {
  return { source: "tui", operation, type: "validation_error", message, data, causes: [] }
}
