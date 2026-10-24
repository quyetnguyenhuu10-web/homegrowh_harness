import { sessionModel } from "../../../../../../lib/session-runtime-v2/dist/index.js"
import { isJsonObject } from "./json-object.js"
import { hostError } from "../error.js"
import { installedRuntimeConfig } from "./runtime-install.js"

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

const RUNTIME_CONFIG = installedRuntimeConfig()

function fail(error: NonNullable<Awaited<ReturnType<typeof sessionModel.invoke>>["error"]>): never {
  throw error
}

function unwrapResult(result: Awaited<ReturnType<typeof sessionModel.invoke>>): unknown {
  if (result.error !== null) return fail(result.error)
  return result.value
}
function modelOption(value: unknown): value is ModelOption {
  if (!isJsonObject(value) || typeof value.provider !== "string"
    || typeof value.model_id !== "string" || typeof value.name !== "string"
    || typeof value.credential_signature !== "string"
    || typeof value.context_limit !== "number"
    || (value.reasoning_effort !== undefined && typeof value.reasoning_effort !== "string"))
    return false
  if (value.reasoning_efforts !== undefined) {
    if (!Array.isArray(value.reasoning_efforts)) return false
    const efforts: unknown[] = value.reasoning_efforts
    if (!efforts.every(item => typeof item === "string")) return false
  }
  return true
}

export async function createModelApi(): Promise<ModelApi> {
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
      return run(async () => {
        const options = unwrapResult(await sessionModel.invoke("list_models", { runtime_config_path: RUNTIME_CONFIG }))
        if (!Array.isArray(options)) throw hostError("list_models", "protocol_error", "Invalid model list")
        const entries: unknown[] = options
        if (!entries.every(modelOption)) throw hostError("list_models", "protocol_error", "Invalid model entry")
        return entries.filter(modelOption)
      })
    },
    async activeModel() {
      return run(async () => {
        const selected = unwrapResult(await sessionModel.invoke("get_active_model", { runtime_config_path: RUNTIME_CONFIG }))
        if (!modelOption(selected)) throw hostError("get_active_model", "protocol_error", "Invalid active model")
        return selected
      })
    },
    async setActiveModel(modelId: string, reasoningEffort: string | null) {
      await run(async () => {
        const updated = unwrapResult(await sessionModel.invoke("set_active_model", {
          runtime_config_path: RUNTIME_CONFIG, model_id: modelId,
          reasoning_effort: reasoningEffort,
        }))
        if (updated !== true) throw hostError("set_active_model", "protocol_error", "Invalid model update result")
      })
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}
