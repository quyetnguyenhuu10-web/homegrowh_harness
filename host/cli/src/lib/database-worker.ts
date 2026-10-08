import { resolve } from "node:path"

import { PluginRegistry, type HHError, type PluginHandle } from "@hh/plugin-loader"
import type { RuntimeEvent } from "../runtime.js"

const DATABASE_MANIFEST = resolve(import.meta.dir, "../../../../plugins/database/plugin.json")

type DatabaseWorkerMethod =
  | "append_event"
  | "append_user"
  | "page"
  | "read_message_body"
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
      return value<{ row_position: bigint }>(await database.call("append", directory, file, event))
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
      if (api === undefined) throw new Error("Database read_event_page API was not found")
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
      return value(await database.call("read_message_body", directory, file))
    }
    case "get_session_current": {
      const [directory, file] = request.args as [string, string]
      return value(await database.call("get_session_current", directory, file))
    }
  }
}

self.onmessage = (event: MessageEvent<DatabaseWorkerRequest>) => {
  void (async () => {
    let response: DatabaseWorkerResponse
    try {
      response = { id: event.data.id, ok: true, value: await invoke(event.data) }
    } catch (error) {
      response = { id: event.data.id, ok: false, error }
    }
    self.postMessage(response)
  })()
}
