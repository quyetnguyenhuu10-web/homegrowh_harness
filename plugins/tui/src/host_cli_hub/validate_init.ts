import type { TuiBootstrapInit } from "../host_cli_hub.types.js"

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const optionalString = (value: unknown): boolean => value === undefined || typeof value === "string"
const optionalNumber = (value: unknown): boolean => value === undefined || typeof value === "number"
const stringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string")
export function isTuiBootstrapInit(value: unknown): value is TuiBootstrapInit {
  return object(value) && Array.isArray(value.models) && typeof value.activeModelId === "string"
    && Array.isArray(value.accessOptions)
    && value.models.every((model: unknown) => object(model) && typeof model.model_id === "string"
      && typeof model.name === "string" && typeof model.provider === "string"
      && optionalNumber(model.context_limit) && optionalString(model.reasoning_effort)
      && (model.reasoning_efforts === undefined || stringArray(model.reasoning_efforts)))
    && value.accessOptions.every((access: unknown) => object(access)
      && typeof access.id === "string" && typeof access.description === "string")
    && optionalString(value.activeAccessId) && optionalString(value.placeholder)
}

