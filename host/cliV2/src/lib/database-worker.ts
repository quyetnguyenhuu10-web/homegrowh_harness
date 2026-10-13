import { resolve } from "node:path"

import { PluginRegistry, normalize_error, type HHError, type PluginHandle } from "@hh/plugin-loader"
import { hostError } from "../error.js"
import type { RuntimeEvent } from "../runtime.js"

const DATABASE_MANIFEST = resolve(import.meta.dir, "../../../../plugins/database/plugin.json")
const PROTOCOL_REGISTRY = resolve(import.meta.dir, "../../../../configs/model_protocol.json")

type DatabaseWorkerMethod =
  | "append_event"
  | "append_user"
  | "page"
  | "read_message_body"
  | "materialize_normalized_history"
  | "read_normalized_history"
  | "read_protocol_history"
  | "get_session_current"

type DatabaseWorkerRequest = {
  id: number
  method: DatabaseWorkerMethod
  args: unknown[]
}

type DatabaseWorkerResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: unknown }

type DatabaseWorkerReady =
  | { type: "ready"; ok: true }
  | { type: "ready"; ok: false; error: unknown }

function fail(error: HHError): never {
  throw error
}

async function value<T>(result: Awaited<ReturnType<PluginHandle["call"]>>): Promise<T> {
  if (result.error !== null) return fail(result.error)
  const pluginResult = result.value as { value: T | null; error: HHError | null }
  if (pluginResult.error !== null) return fail(pluginResult.error)
  return pluginResult.value as T
}

const registry = new PluginRegistry()
const loaded = await registry.load(DATABASE_MANIFEST)
const database = loaded.error === null ? loaded.value : null
const startupError = loaded.error

self.postMessage(
  database === null
    ? ({ type: "ready", ok: false, error: startupError } satisfies DatabaseWorkerReady)
    : ({ type: "ready", ok: true } satisfies DatabaseWorkerReady),
)

async function invoke(request: DatabaseWorkerRequest): Promise<unknown> {
  if (database === null) throw startupError

  switch (request.method) {
    case "append_event":
    case "append_user": {
      const [directory, file, event] = request.args as [string, string, RuntimeEvent]
      const api = database.apis.find((entry) => entry.name === "append")
      if (api === undefined) throw hostError("append", "configuration_error", "Database append API was not found")
      return value<{ row_position: bigint }>(await api.invoke({
        directory, file, event, protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "page": {
      const [directory, file, before, limit, after] = request.args as [
        string,
        string,
        bigint | undefined,
        number,
        bigint | undefined,
      ]
      const api = database.apis.find((candidate) => candidate.name === "read_event_page")
      if (api === undefined) throw hostError("read_event_page", "configuration_error", "Database read_event_page API was not found")
      const result = await api.invoke({
        directory,
        file,
        limit,
        ...(before === undefined ? {} : { before_row_position: before }),
        ...(after === undefined ? {} : { after_row_position: after }),
      })
      if (result.error !== null) throw result.error
      const pluginResult = result.value as { value: unknown; error: HHError | null }
      if (pluginResult.error !== null) throw pluginResult.error
      return pluginResult.value
    }
    case "read_message_body": {
      const [directory, file] = request.args as [string, string]
      const api = database.apis.find((entry) => entry.name === "read_message_body")
      if (api === undefined) throw hostError("read_message_body", "configuration_error", "Database read_message_body API was not found")
      const result = await api.invoke({ directory, file, protocol_registry_path: PROTOCOL_REGISTRY })
      return value(result)
    }
    case "materialize_normalized_history":
    case "read_normalized_history": {
      const [directory, file] = request.args
      const api = database.apis.find((entry) => entry.name === request.method)
      if (api === undefined) throw hostError(request.method, "configuration_error", `Database ${request.method} API was not found`)
      return value(await api.invoke({
        directory, file,
        protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "read_protocol_history": {
      const [directory, file, endpointUrl, includeThinking] = request.args
      const api = database.apis.find((entry) => entry.name === "read_protocol_history")
      if (api === undefined) throw hostError("read_protocol_history", "configuration_error", "Database read_protocol_history API was not found")
      return value(await api.invoke({
        directory, file, endpoint_url: endpointUrl,
        protocol_registry_path: PROTOCOL_REGISTRY,
        include_thinking_in_history: includeThinking,
      }))
    }
    case "get_session_current": {
      const [directory, file] = request.args as [string, string]
      const api = database.apis.find((entry) => entry.name === "get_session_current")
      if (api === undefined) throw hostError("get_session_current", "configuration_error", "Database get_session_current API was not found")
      const result = await api.invoke({ directory, file, protocol_registry_path: PROTOCOL_REGISTRY })
      return value(result)
    }
  }
}

self.onmessage = (event: MessageEvent<DatabaseWorkerRequest>) => {
  void (async () => {
    let response: DatabaseWorkerResponse
    try {
      response = { id: event.data.id, ok: true, value: await invoke(event.data) }
    } catch (error) {
      response = { id: event.data.id, ok: false, error: normalize_error(error, { source: "host_database_worker", operation: event.data.method }) }
    }
    self.postMessage(response)
  })()
}
