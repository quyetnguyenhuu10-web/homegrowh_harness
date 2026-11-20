import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"
/** Persisted model selection is a data shape. Host supplies the canonical
 * Desktop error/record operators and owns the catalog policy. */
type ActiveModelSelection = { model_id: string; reasoning_effort?: string }
type Model = { model_id: string; reasoning_efforts: readonly string[] }
type ActiveModelWire = {
  error(operation: string, message: string, data?: unknown[]): HHError
  object(value: unknown): value is Record<string, unknown>
  normalizeError(value: unknown, context: { source: string; operation: string; data?: unknown[] }): HHError
}

const filename = "model_active.json"

/** The Session model catalog, not a persisted file, is the authority for valid selections. */
export function validateActiveModel(selection: ActiveModelSelection, models: readonly Model[], { error }: ActiveModelWire): ActiveModelSelection {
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

/** Read stored data only; the Host decides catalog validation and UI fallback. */
export async function readActiveModel(directory: string, { error, object, normalizeError }: ActiveModelWire): Promise<ActiveModelSelection | null> {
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
    causes: [normalizeError(cause, { source: "desktop", operation: "parse_model_active" })] } }
  if (!object(parsed) || typeof parsed.model_id !== "string" || !parsed.model_id
    || parsed.reasoning_effort !== undefined && typeof parsed.reasoning_effort !== "string")
    throw error("model_active", "Invalid persisted model selection", [{ path }])
  return {
    model_id: parsed.model_id,
    ...(typeof parsed.reasoning_effort === "string" ? { reasoning_effort: parsed.reasoning_effort } : {}),
  }
}

/** Atomic replacement: never leave a partial model_active.json after interruption. */
export async function writeActiveModel(directory: string, selection: ActiveModelSelection, { error, normalizeError }: ActiveModelWire): Promise<void> {
  const path = join(directory, filename), temporary = join(directory, `.${filename}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(selection, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    await rename(temporary, path)
  }
  catch (cause) {
    try { await rm(temporary, { force: true }) }
    catch (cleanup) { throw { ...error("model_active", "Failed to commit model selection and clean temporary file",
      [{ path, temporary }]), causes: [
        normalizeError(cause, { source: "desktop", operation: "write_model_active" }),
        normalizeError(cleanup, { source: "desktop", operation: "cleanup_model_active" }),
      ] } }
    throw cause
  }
}
