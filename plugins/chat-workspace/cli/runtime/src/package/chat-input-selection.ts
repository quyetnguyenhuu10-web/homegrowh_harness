import type { ChatInput } from "./ui-contract.js"
import type { ModelOption } from "../lib/model-api.contract.js";
import type { AccessOption } from "../lib/access-api.contract.js";
import { hostError } from "../error.shared_leaf.js"

export function selectedModel(models: readonly ModelOption[], input: ChatInput): ModelOption {
  const modelId = input.items.model_id
  if (typeof modelId !== "string" || modelId.length === 0) {
    throw hostError("select_model", "validation_error", "Chat input does not contain model_id")
  }
  const model = models.find((entry) => entry.model_id === modelId)
  if (model === undefined) throw hostError("select_model", "validation_error", "Unknown model_id from ChatContainer", [{ modelId }])
  return model
}

export function selectedAccess(accessOptions: readonly AccessOption[], input: ChatInput): AccessOption {
  const accessId = input.items.access
  if (typeof accessId !== "string" || accessId.length === 0) {
    throw hostError("select_access", "validation_error", "Chat input does not contain access")
  }
  const access = accessOptions.find((entry) => entry.id === accessId)
  if (access === undefined) throw hostError("select_access", "validation_error", "Unknown access from ChatContainer", [{ accessId }])
  return access
}


