import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { normalize_error } from "../../../../../../package/error_contract/error.mjs"
import { hostError } from "../error.js"
import { isJsonObject } from "./json-object.js"

/** Select only protocol-completed provider snapshots, not SSE deltas. The
 * accepted event types come from the database protocol JSON, never vendor
 * names hardcoded in Host or Session. HH-RAW-NORMALIZED-20261011 */
const REGISTRY_PATH = resolve(import.meta.dir, "../../../../../../configs/model_protocol.json")
let completedEventTypes: ReadonlySet<string> | null = null

function readObject(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isJsonObject(value)) throw hostError("read_snapshot_protocol", "configuration_error", "Snapshot protocol document must be a JSON object", [{ path }])
    return value
  } catch (error) {
    throw normalize_error(error, {
      source: "host_cli", operation: "read_snapshot_protocol", data: [{ path }],
    })
  }
}

export function isNativeCompletedSnapshot(payload: Record<string, unknown>): boolean {
  if (completedEventTypes === null) {
    const registry = readObject(REGISTRY_PATH)
    if (typeof registry.database_events !== "string") {
      throw hostError("read_snapshot_protocol", "configuration_error", "model_protocol.json has no database_events configuration", [{ path: REGISTRY_PATH }])
    }
    const sourcePath = resolve(dirname(REGISTRY_PATH), registry.database_events)
    const rules = readObject(sourcePath)
    const native = rules.native_snapshots
    if (!isJsonObject(native) || !Array.isArray(native.completed_event_types)) {
      throw hostError("read_snapshot_protocol", "configuration_error", "database native_snapshots.completed_event_types must be a string array", [{ path: sourcePath }])
    }
    const types: string[] = []
    const values: unknown[] = native.completed_event_types
    for (const type of values) {
      if (typeof type !== "string" || type.length === 0) {
        throw hostError("read_snapshot_protocol", "configuration_error", "database native_snapshots.completed_event_types must be a string array", [{ path: sourcePath, value: type }])
      }
      types.push(type)
    }
    completedEventTypes = new Set(types)
  }
  return typeof payload.type === "string" && completedEventTypes.has(payload.type)
}
