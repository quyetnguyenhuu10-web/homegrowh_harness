/** The UI shares the native six-field error envelope, without importing Host. */
export type TuiError = {
  source: string
  operation: string
  type: string
  message: string
  data: unknown[]
  causes: TuiError[]
}

export function tuiError(operation: string, message: string, data: unknown[] = []): TuiError {
  return { source: "tui", operation, type: "validation_error", message, data, causes: [] }
}
