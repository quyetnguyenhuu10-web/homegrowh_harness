import { resolve } from "node:path"
import { serialize, deserialize } from "node:v8"
import { hostError } from "../error.shared_leaf.js"
import type { RuntimeEvent } from "../runtime.js"
import { isJsonObject } from "./json-object.shared_leaf.js"

type HHError = ReturnType<typeof hostError>
type DatabaseStore = {
  invoke(name: string, input: Record<string, unknown>): Promise<{
    value: unknown; error: HHError | null
  }>
}
type WorkerHubConnection = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  receive(handle: string): Promise<{
    kind: "data" | "receipt"; status: string; message_id: string; payload: Uint8Array
  }>
}
/** The process entry supplies the canonical native Message Hub, SQLite owner
 * and error contract. This implementation alone owns the existing RPC
 * validation, per-ID concurrency, ACKs and complete error propagation. */
export async function runDatabaseWorker(ports: {
  connectHub(endpoint: string, executable: string): Promise<WorkerHubConnection>
  createConversationStore(): DatabaseStore
  normalizeError(cause: unknown, context: {
    source: string; operation: string; data?: unknown[]
  }): HHError
}): Promise<void> {
const PROTOCOL_REGISTRY = resolve(import.meta.dir, "../../../../../../configs/model_protocol.json")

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

function unwrapResult(result: Awaited<ReturnType<DatabaseStore["invoke"]>>): unknown {
  if (result.error !== null) return fail(result.error)
  return result.value
}

function uint(value: unknown): value is number | bigint {
  return typeof value === "bigint" && value >= 0n
    || typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}
function runtimeEvent(value: unknown): value is RuntimeEvent {
  if (!isJsonObject(value) || typeof value.kind !== "string"
    || !uint(value.sequence) || !uint(value.timestamp_ms)
    || typeof value.source !== "string" || typeof value.level !== "number"
    || typeof value.type !== "string" || !Array.isArray(value.references)) return false
  const references: unknown[] = value.references
  return references.every(reference => isJsonObject(reference)
    && typeof reference.type === "string" && typeof reference.value === "string")
}
const methods: ReadonlySet<string> = new Set<DatabaseWorkerMethod>([
  "append_event", "save_terminal_result", "read_terminal_stream", "append_user",
  "page", "read_message_body", "materialize_normalized_history",
  "read_normalized_history", "read_protocol_history", "get_session_current",
])
function decodeRequest(value: unknown): DatabaseWorkerRequest {
  if (!isJsonObject(value) || typeof value.id !== "number"
    || !Number.isSafeInteger(value.id) || typeof value.method !== "string"
    || !methods.has(value.method) || !Array.isArray(value.args))
    return fail(hostError("decode_request", "protocol_error", "Invalid Database worker request"))
  // Each method is checked again against its own argument contract in invoke().
  const args: unknown[] = value.args
  const method = value.method
  if (method === "append_event" || method === "append_user"
    || method === "save_terminal_result" || method === "read_terminal_stream"
    || method === "page" || method === "read_message_body"
    || method === "materialize_normalized_history"
    || method === "read_normalized_history"
    || method === "read_protocol_history" || method === "get_session_current")
    return { id: value.id, method, args }
  return fail(hostError("decode_request", "protocol_error", "Unknown Database worker method"))
}

const hubEndpoint = process.env.HH_DB_HUB_ENDPOINT
const hubExecutable = process.env.HH_DB_HUB_EXECUTABLE
const requestsAddress = process.env.HH_DB_REQUESTS_ADDRESS
const responsesAddress = process.env.HH_DB_RESPONSES_ADDRESS
if (!hubEndpoint || !hubExecutable || !requestsAddress || !responsesAddress)
  throw hostError("database_worker", "configuration_error", "Missing Message Hub worker addressing")
const hub = await ports.connectHub(hubEndpoint, hubExecutable)
const receiver = await hub.register(requestsAddress)
// The Worker owns its in-process Store handle. Message Hub stays the
// correlated transport to Host while SQLite operations execute here.
let database: DatabaseStore | null = null
let startupError: HHError | null = null
try {
  database = ports.createConversationStore()
} catch (error) {
  startupError = ports.normalizeError(error, {
    source: "host_database_worker", operation: "create_conversation_store",
  })
}

await hub.send(responsesAddress, serialize(
  database === null
    ? ({ type: "ready", ok: false, error: startupError } satisfies DatabaseWorkerReady)
    : ({ type: "ready", ok: true } satisfies DatabaseWorkerReady),
), requestsAddress)

async function invoke(request: DatabaseWorkerRequest): Promise<unknown> {
  if (database === null) throw startupError ?? hostError(
    "create_conversation_store", "dependency_error", "Conversation Store could not be initialized")
  const [directory, file, third, fourth, fifth] = request.args
  if (typeof directory !== "string" || typeof file !== "string")
    throw hostError("invoke", "protocol_error", "Database directory and file must be strings")

  switch (request.method) {
    case "save_terminal_result": {
      if (typeof third !== "string" || typeof fourth !== "number" || typeof fifth !== "string")
        throw hostError("invoke", "protocol_error", "Invalid terminal save arguments")
      return unwrapResult(await database.invoke("save_terminal_result", {
        directory, file, terminal_id: third, command_id: fourth,
        bytes_base64: fifth,
      }))
    }
    case "read_terminal_stream": {
      if (typeof third !== "string" || typeof fourth !== "number")
        throw hostError("invoke", "protocol_error", "Invalid terminal stream arguments")
      return unwrapResult(await database.invoke("read_terminal_stream", {
        directory, file, terminal_id: third, command_id: fourth,
      }))
    }
    case "append_event":
    case "append_user": {
      if (!runtimeEvent(third))
        throw hostError("invoke", "protocol_error", "Invalid database append event")
      return unwrapResult(await database.invoke("append", {
        directory, file, event: third, protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "page": {
      if (typeof fourth !== "number" || !Number.isSafeInteger(fourth)
        || (third !== undefined && !uint(third))
        || (fifth !== undefined && !uint(fifth)))
        throw hostError("invoke", "protocol_error", "Invalid database page arguments")
      return unwrapResult(await database.invoke("read_event_page", {
        directory,
        file,
        limit: fourth,
        ...(third === undefined ? {} : { before_row_position: third }),
        ...(fifth === undefined ? {} : { after_row_position: fifth }),
      }))
    }
    case "read_message_body": {
      return unwrapResult(await database.invoke("read_message_body", {
        directory, file, protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "materialize_normalized_history":
    case "read_normalized_history": {
      return unwrapResult(await database.invoke(request.method, {
        directory, file,
        protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
    case "read_protocol_history": {
      if (typeof third !== "string" || typeof fourth !== "boolean")
        throw hostError("invoke", "protocol_error", "Invalid database protocol history arguments")
      return unwrapResult(await database.invoke("read_protocol_history", {
        directory, file, endpoint_url: third,
        protocol_registry_path: PROTOCOL_REGISTRY,
        include_thinking_in_history: fourth,
      }))
    }
    case "get_session_current": {
      return unwrapResult(await database.invoke("get_session_current", {
        directory, file, protocol_registry_path: PROTOCOL_REGISTRY,
      }))
    }
  }
  throw hostError("invoke", "protocol_error", "Unknown database worker method")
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
    const decoded: unknown = deserialize(Buffer.from(packet.payload))
    const request = decodeRequest(decoded)
    // Preserve the previous Worker semantics: requests may execute concurrently,
    // with their responses correlated by id rather than by completion order.
    void (async () => {
      let response: DatabaseWorkerResponse
      try {
        response = { id: request.id, ok: true, value: await invoke(request) }
      } catch (error) {
        response = { id: request.id, ok: false, error: ports.normalizeError(error, { source: "host_database_worker", operation: request.method }) }
      }
      await hub.send(responsesAddress, serialize(response), requestsAddress)
    })().catch(error => {
      throw ports.normalizeError(error, { source: "host_database_worker", operation: "send_response" })
    })
  }
})().catch(error => {
  throw ports.normalizeError(error, { source: "host_database_worker", operation: "receive" })
})
}
