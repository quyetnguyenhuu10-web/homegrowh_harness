/** Structural failure contract. Runtime error construction remains a private leaf. */
export type CoreError = {
  source: string
  operation: string
  type: string
  message: string
  data: unknown[]
  causes: CoreError[]
}
