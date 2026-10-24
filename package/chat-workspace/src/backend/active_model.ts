import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { error, object, type ActiveModelSelection, type Model } from "../protocol.public.js"

const filename = "model_active.json"

/** The Session model catalog, not a persisted file, is the authority for valid selections. */
export function validateActiveModel(selection: ActiveModelSelection, models: readonly Model[]): ActiveModelSelection {
  const model = models.find(item => item.model_id === selection.model_id)
  if (!model) throw error("model_active", "Selected model is not in the current catalog", [{ model_id: selection.model_id }])
  const efforts = model.reasoning_efforts
  if (efforts.length === 0) {
    if (selection.reasoning_effort !== undefined)
      throw error("model_active", "Model does not support reasoning effort", [{ model_id: selection.model_id }])
    return { model_id: model.model_id }
  }
  if (typeof selection.reasoning_effort !== "string" || !efforts.includes(selection.reasoning_effort))
    throw error("model_active", "Reasoning effort is not supported by the model",
      [{ model_id: selection.model_id, reasoning_effort: selection.reasoning_effort }])
  return { model_id: model.model_id, reasoning_effort: selection.reasoning_effort }
}

export async function readActiveModel(directory: string, models: readonly Model[]): Promise<ActiveModelSelection | null> {
  const path = join(directory, filename)
  let text: string
  try { text = await readFile(path, "utf8") }
  catch (cause) {
    if (object(cause) && cause.code === "ENOENT") return null
    throw cause
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) }
  catch (cause) { throw { ...error("model_active", "Cannot parse saved model selection", [{ path }]),
    causes: [normalize_error(cause, { source: "desktop", operation: "parse_model_active" })] } }
  if (!object(parsed) || typeof parsed.model_id !== "string" || !parsed.model_id
    || parsed.reasoning_effort !== undefined && typeof parsed.reasoning_effort !== "string")
    throw error("model_active", "Invalid persisted model selection", [{ path }])
  return validateActiveModel({
    model_id: parsed.model_id,
    ...(typeof parsed.reasoning_effort === "string" ? { reasoning_effort: parsed.reasoning_effort } : {}),
  }, models)
}

/** Atomic replacement: never leave a partial model_active.json after interruption. */
export async function writeActiveModel(directory: string, selection: ActiveModelSelection): Promise<void> {
  const path = join(directory, filename), temporary = join(directory, `.${filename}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(selection, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    await rename(temporary, path)
  }
  catch (cause) {
    try { await rm(temporary, { force: true }) }
    catch (cleanup) { throw { ...error("model_active", "Failed to commit model selection and clean temporary file",
      [{ path, temporary }]), causes: [
        normalize_error(cause, { source: "desktop", operation: "write_model_active" }),
        normalize_error(cleanup, { source: "desktop", operation: "cleanup_model_active" }),
      ] } }
    throw cause
  }
}
