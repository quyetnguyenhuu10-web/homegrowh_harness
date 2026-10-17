import { resolve } from "node:path"
import { serialize, deserialize } from "node:v8"
import { HubChannel } from "../../../../lib/message_hub/ts/hub-channel.js"

import { normalize_error, type HHError } from "../../../../package/error_contract/error.mjs"
import { createRemotePluginRegistry, type RemotePluginHandle, type RemotePluginRegistry } from "./plugin-hub-client.js"
import { hostError } from "../error.js"
import type { RuntimeEvent } from "../runtime.js"

const DATABASE_CAPABILITY = "database.events"
const PROTOCOL_REGISTRY = resolve(import.meta.dir, "../../../../configs/model_protocol.json")

type DatabaseWorkerMethod =
  | "append_event"
  | "save_terminal_result"
  | "read_terminal_stream"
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

async function value<T>(result: Awaited<ReturnType<RemotePluginHandle["invoke"]>>): Promise<T> {
  if (result.error !== null) return fail(result.error)
  return result.value as T
}

const hubEndpoint = process.env.HH_DB_HUB_ENDPOINT
const hubExecutable = process.env.HH_DB_HUB_EXECUTABLE
const requestsAddress = process.env.HH_DB_REQUESTS_ADDRESS
const responsesAddress = process.env.HH_DB_RESPONSES_ADDRESS
if (!hubEndpoint || !hubExecutable || !requestsAddress || !responsesAddress)
  throw hostError("database_worker", "configuration_error", "Missing Message Hub worker addressing")
const hub = await HubChannel.connect(hubEndpoint, hubExecutable)
const receiver = await hub.register(requestsAddress)
// The independent Plugin Registry service owns plugin modules and their
// lifecycle. This worker owns only Database's API mapping and response IDs.
// Reuse the same Message Hub connection; no plugin executes inside Host.
let database: RemotePluginHandle | null = null
let startupError: HHError | null = null
let registry: RemotePluginRegistry | null = null
try {
  registry = await createRemotePluginRegistry(hub)
  const loaded = await registry.resolve(DATABASE_CAPABILITY)
  if (loaded.error !== null) startupError = loaded.error
  else database = loaded.value
} catch (error) {
  startupError = normalize_error(error, {
    source: "host_database_worker", operation: "remote_plugin_load",
  })
}

await hub.send(responsesAddress, serialize(
  database === null
    ? ({ type: "ready", ok: false, error: startupError } satisfies DatabaseWorkerReady)
    : ({ type: "ready", ok: true } satisfies DatabaseWorkerReady),
), requestsAddress)

async function invoke(request: DatabaseWorkerRequest): Promise<unknown> {
  if (database === null) throw startupError ?? hostError(
    "remote_plugin_load", "dependency_error", "Database plugin was not loaded")

  switch (request.method) {
    case "save_terminal_result": {
      const [directory, file, terminalId, commandId, bytesBase64] = request.args as
        [string, string, string, number, string]
      return value(await database.invoke("save_terminal_result", {
        directory, file, terminal_id: terminalId, command_id: commandId,
        bytes_base64: bytesBase64,
      }))
    }
    case "read_terminal_stream": {
      const [directory, file, terminalId, commandId] = request.args as [string, string, string, number]
      return value(await database.invoke("read_terminal_stream", {
        directory, file, terminal_id: terminalId, command_id: commandId,
      }))
    }
    case "append_event":
    case "append_user": {
      const [directory, file, event] = request.args as [string, string, RuntimeEvent]
      return value<{ row_position: bigint }>(await database.invoke("append", {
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
      return value(await database.invoke("read_event_page", {
        directory,
        file,
        limit,
        ...(before === undefined ? {} : { before_row_position: before }),
        ...(after === undefined ? {} : { after_row_position: after }),
      }))
    }
    case "read_message_body": {
      const [directory, file] = request.args as [string, string]
      return value(await database.invoke("read_message_body", {
        directory, file, protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "materialize_normalized_history":
    case "read_normalized_history": {
      const [directory, file] = request.args
      return value(await database.invoke(request.method, {
        directory, file,
        protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "read_protocol_history": {
      const [directory, file, endpointUrl, includeThinking] = request.args
      return value(await database.invoke("read_protocol_history", {
        directory, file, endpoint_url: endpointUrl,
        protocol_registry_path: PROTOCOL_REGISTRY,
        include_thinking_in_history: includeThinking,
      }))
    }
    case "get_session_current": {
      const [directory, file] = request.args as [string, string]
      return value(await database.invoke("get_session_current", {
        directory, file, protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
  }
}

// One address-bound receive loop; business API and parallel DB calls are unchanged.
void (async () => {
  for (;;) {
    const packet = await hub.receive(receiver)
    if (packet.kind === "receipt") {
      if (packet.status === "accepted" || packet.status === "delivered") continue
      throw hostError("database_delivery", "dependency_error", "Host database reply was not delivered",
        [{ message_id: packet.message_id, status: packet.status }])
    }
    const request = deserialize(Buffer.from(packet.payload)) as DatabaseWorkerRequest
    // Preserve the previous Worker semantics: requests may execute concurrently,
    // with their responses correlated by id rather than by completion order.
    void (async () => {
      let response: DatabaseWorkerResponse
      try {
        response = { id: request.id, ok: true, value: await invoke(request) }
      } catch (error) {
        response = { id: request.id, ok: false, error: normalize_error(error, { source: "host_database_worker", operation: request.method }) }
      }
      await hub.send(responsesAddress, serialize(response), requestsAddress)
    })().catch(error => {
      throw normalize_error(error, { source: "host_database_worker", operation: "send_response" })
    })
  }
})().catch(error => {
  throw normalize_error(error, { source: "host_database_worker", operation: "receive" })
})
