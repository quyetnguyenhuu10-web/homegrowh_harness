import type { HHError } from "./error.contract.js"
export type { HHError } from "./error.contract.js"

/** @shared-leaf-reason: Host operation errors have one six-field schema and must be constructed consistently by independent CLI, parser and worker leaf operations. */
/** @shared-leaf-alternatives: Passing an error constructor down from every Public operation would make each local validation callback stateful; duplicating error shapes in each leaf risks metadata drift. */
export function hostError(
  operation: string, type: string, message: string,
  data: unknown[] = [], causes: HHError[] = [], source = "host_cli",
): HHError {
  return { source, operation, type, message, data, causes }
}
