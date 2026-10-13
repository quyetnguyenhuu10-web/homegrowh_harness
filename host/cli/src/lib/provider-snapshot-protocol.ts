import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { normalize_error, type HHError } from "@hh/plugin-loader"
import { isJsonObject } from "./json-object.js"

/** Select only protocol-completed provider snapshots, not SSE deltas. The
 * accepted event types come from the database protocol JSON, never vendor
 * names hardcoded in Host or Session. HH-RAW-NORMALIZED-20261011 */
const REGISTRY_PATH = resolve(import.meta.dir, "../../../../configs/model_protocol.json")
let completedEventTypes: ReadonlySet<string> | null = null

function protocolError(message: string, path = REGISTRY_PATH): HHError {
  return { source: "host_cli", operation: "read_snapshot_protocol", type: "configuration_error", message, data: [{ path }], causes: [] }
}

function readObject(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isJsonObject(value)) throw protocolError("Snapshot protocol document must be a JSON object", path)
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
      throw protocolError("model_protocol.json has no database_events configuration")
    }
    const sourcePath = resolve(dirname(REGISTRY_PATH), registry.database_events)
    const rules = readObject(sourcePath)
    const native = rules.native_snapshots
    if (!isJsonObject(native) || !Array.isArray(native.completed_event_types)) {
      throw protocolError("database native_snapshots.completed_event_types must be a string array")
    }
    const types: string[] = []
    for (const type of native.completed_event_types) {
      if (typeof type !== "string" || type.length === 0) {
        throw protocolError("database native_snapshots.completed_event_types must be a string array")
      }
      types.push(type)
    }
    completedEventTypes = new Set(types)
  }
  return typeof payload.type === "string" && completedEventTypes.has(payload.type)
}
