/** Process-neutral event received from the native Session or database Worker.
 * The CLI owns the wire shape it validates and forwards through Message Hub;
 * a persistence library is one producer, not the owner of CLI events. */
export type RuntimeEvent = {
  row_position?: number | bigint
  kind: string
  sequence: number | bigint
  timestamp_ms: number | bigint
  source: string
  level: number
  type: string
  references: { type: string; value: string }[]
  data: unknown
  error?: unknown
  command_id?: number | bigint
  state?: string
  result?: unknown
  protocol_version?: number
  exit_code?: number
}
