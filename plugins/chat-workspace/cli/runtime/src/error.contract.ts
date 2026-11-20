/** CLI Message Hub and native EventPort errors use the exact six-field
 * process-neutral wire schema. The canonical implementation remains in
 * @hh/error-contract; this declaration owns only the serialized shape. */
export type HHError = {
  source: string
  operation: string
  type: string
  message: string
  data: unknown[]
  causes: HHError[]
}
