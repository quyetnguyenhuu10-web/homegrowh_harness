import { PluginRegistry, type HHError, type PluginHandle } from "@hh/plugin-loader"
import { resolve } from "node:path"

export type ModelOption = {
  provider: string
  model_id: string
  name: string
  credential_signature: string
  context_limit: number
  reasoning_efforts?: string[]
  reasoning_effort?: string
}

export type ModelApi = {
  listModels(): Promise<ModelOption[]>
  activeModel(): Promise<ModelOption>
  setActiveModel(modelId: string, reasoningEffort: string | null): Promise<void>
  setErrorHandler(handler: (error: unknown) => void): void
}

const SESSION_MANIFEST = resolve(import.meta.dir, "../../../../plugins/session-api-v2/plugin.json")
const RUNTIME_CONFIG = resolve(import.meta.dir, "../../../../configs/runtimev2.toml")

function fail(error: HHError): never {
  throw error
}

async function value<T>(result: Awaited<ReturnType<PluginHandle["call"]>>): Promise<T> {
  if (result.error !== null) return fail(result.error)
  const pluginResult = result.value as { value: T | null; error: HHError | null }
  if (pluginResult.error !== null) return fail(pluginResult.error)
  return pluginResult.value as T
}

export async function createModelApi(): Promise<ModelApi> {
  const registry = new PluginRegistry()
  const loaded = await registry.load(SESSION_MANIFEST)
  if (loaded.error !== null) return fail(loaded.error)
  const session = loaded.value
  let errorHandler: ((error: unknown) => void) | null = null

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      errorHandler?.(error)
      throw error
    }
  }

  return {
    async listModels() {
      return run(async () => value<ModelOption[]>(await session.call("list_models", RUNTIME_CONFIG)))
    },
    async activeModel() {
      return run(async () => value<ModelOption>(await session.call("get_active_model", RUNTIME_CONFIG)))
    },
    async setActiveModel(modelId: string, reasoningEffort: string | null) {
      await run(async () => value<true>(await session.call(
        "set_active_model", RUNTIME_CONFIG, modelId, reasoningEffort,
      )))
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}
