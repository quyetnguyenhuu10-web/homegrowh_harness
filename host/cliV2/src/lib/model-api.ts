import type { HHError } from "../../../../package/error_contract/error.mjs"
import { resolve } from "node:path"
import { configuredRemotePluginRegistry, type RemotePluginRegistry, type RemotePluginHandle } from "./plugin-hub-client.js"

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

const MODEL_CAPABILITY = "session.model"
const RUNTIME_CONFIG = resolve(import.meta.dir, "../../../../configs/runtimev2.toml")

function fail(error: HHError): never {
  throw error
}

async function value<T>(result: Awaited<ReturnType<RemotePluginHandle["invoke"]>>): Promise<T> {
  if (result.error !== null) return fail(result.error)
  return result.value as T
}

export async function createModelApi(registry: RemotePluginRegistry = configuredRemotePluginRegistry()): Promise<ModelApi> {
  const loaded = await registry.resolve(MODEL_CAPABILITY)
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
      return run(async () => value<ModelOption[]>(await session.invoke("list_models", {
        runtime_config_path: RUNTIME_CONFIG,
      })))
    },
    async activeModel() {
      return run(async () => value<ModelOption>(await session.invoke("get_active_model", {
        runtime_config_path: RUNTIME_CONFIG,
      })))
    },
    async setActiveModel(modelId: string, reasoningEffort: string | null) {
      await run(async () => value<true>(await session.invoke("set_active_model", {
        runtime_config_path: RUNTIME_CONFIG, model_id: modelId,
        reasoning_effort: reasoningEffort,
      })))
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}
