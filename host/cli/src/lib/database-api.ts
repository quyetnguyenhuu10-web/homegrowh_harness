import { resolve } from "node:path"

import { PluginRegistry, type HHError, type PluginHandle } from "@hh/plugin-loader"
import type { RuntimeEvent } from "../runtime.js"

export type DatabaseHistory = { messages: Array<Record<string, unknown>> }

export type DatabaseSessionCurrent = {
  provider: string
  model_id: string
  messages: Array<Record<string, unknown>>
}

export type AppendUserResult = { row_position: bigint }

export type DatabaseApi = {
  appendEvent(directory: string, file: string, event: RuntimeEvent): Promise<void>
  page(directory: string, file: string, before?: bigint, limit?: number, after?: bigint): Promise<{ events: RuntimeEvent[]; has_older: boolean; has_newer: boolean }>
  appendUser(
    directory: string,
    file: string,
    event: RuntimeEvent,
  ): Promise<AppendUserResult>
  history(directory: string, file: string): Promise<DatabaseHistory | null>
  sessionCurrent(directory: string, file: string): Promise<DatabaseSessionCurrent | null>
}

const DATABASE_MANIFEST = resolve(import.meta.dir, "../../../../plugins/database/plugin.json")

function fail(error: HHError): never {
  throw error
}

async function value<T>(result: Awaited<ReturnType<PluginHandle["call"]>>): Promise<T> {
  if (result.error !== null) return fail(result.error)
  const pluginResult = result.value as { value: T | null; error: HHError | null }
  if (pluginResult.error !== null) return fail(pluginResult.error)
  return pluginResult.value as T
}

export async function createDatabaseApi(): Promise<DatabaseApi> {
  const registry = new PluginRegistry()
  const loaded = await registry.load(DATABASE_MANIFEST)
  if (loaded.error !== null) return fail(loaded.error)
  const database = loaded.value

  return {
    async appendEvent(directory, file, event) {
      // Normalized runtime convenience fields are represented in data already.
      const { kind, sequence, timestamp_ms, source, level, type, references, data,
        command_id, state, result, protocol_version, exit_code } = event
      await value(await database.call("append", directory, file,
        { kind, sequence, timestamp_ms, source, level, type, references, data,
          ...(command_id === undefined ? {} : { command_id }), ...(state === undefined ? {} : { state }),
          ...(result === undefined ? {} : { result }), ...(protocol_version === undefined ? {} : { protocol_version }),
          ...(exit_code === undefined ? {} : { exit_code }) }))
    },
    async page(directory, file, before, limit = 120, after) {
      const api = database.apis.find(api => api.name === "read_event_page")!
      return value(await api.invoke({ directory, file, limit, ...(before === undefined ? {} : { before_row_position: before }), ...(after === undefined ? {} : { after_row_position: after }) }))
    },
    async appendUser(directory, file, event) {
      const appended = await value<{ row_position: bigint }>(await database.call(
        "append",
        directory,
        file,
        event,
      ))
      event.row_position = appended.row_position
      return { row_position: appended.row_position }
    },
    async history(directory, file) {
      return value<DatabaseHistory | null>(await database.call("read_message_body", directory, file))
    },
    async sessionCurrent(directory, file) {
      return value<DatabaseSessionCurrent | null>(await database.call("get_session_current", directory, file))
    },
  }
}
