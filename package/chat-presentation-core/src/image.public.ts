import type { ImageGenerationRow } from './types.js'
import { invalid } from './error.js'
import type { ImageGenerationHandle } from "./image.contract.js";

export type { ImageGenerationHandle } from "./image.contract.js";

/** Logical image handle, independent of the browser and the provider stream.
 * One image output item owns exactly one row for its entire lifetime. */
export function createImageGenerationHandle(owner: string, run: string, itemId: string,
  publish: (row: ImageGenerationRow, initial: boolean) => void): ImageGenerationHandle {
  if (!owner || !run || !itemId) throw invalid('image_generation', "Image generation handle requires native identity")
  const id = `generated-image:${owner}:${run}:${itemId}`
  let status: "running" | "generating" | "completed" | "failed" = "running"
  publish({ id, type: "generated_image", status, images: [] }, true)
  const transition = (next: typeof status, images: ImageGenerationRow["images"] = []) => {
    if (status === "completed" || status === "failed") return false
    if (status === "generating" && next === "running") return false
    if (next === "completed" && !images.length) throw invalid('image_generation', "Completed image requires assets")
    if (next !== "completed" && images.length) throw invalid('image_generation', "Only completed image owns assets")
    if (next === status) return false
    status = next
    publish({ id, type: "generated_image", status, images }, false)
    return true
  }
  return { id, update: next => transition(next), finish: images => transition("completed", images),
    fail: () => transition("failed") }
}
