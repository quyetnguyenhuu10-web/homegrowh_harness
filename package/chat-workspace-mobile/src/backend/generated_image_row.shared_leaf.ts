// @shared-leaf-reason: Both historical replay and live display projection must validate and materialize identical generated-image row identities and lifecycle metadata from the same durable event.
// @shared-leaf-alternatives: Running the generated-image byte/DSL projector during history replay would decode payloads twice; copying the row validation into each projector risks image and status mismatches.
type ImageAsset = { id: string; mime: string; size: number; kind?: "image" }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function generatedImageRow<TImage extends ImageAsset = ImageAsset>(owner: string, run: string, event: {
  source?: unknown; type?: unknown; data?: unknown
}): { id: string; type: "generated_image"; status: "running" | "generating" | "completed" | "failed";
  images: TImage[] } | null {
  if (event.source !== "chat_workspace" || event.type !== "generated_image"
    || !record(event.data) || typeof event.data.output_item_id !== "string"
    || !event.data.output_item_id || !Array.isArray(event.data.images)) return null
  const images = event.data.images
  const status = event.data.status ?? "completed"
  if (!["running", "generating", "completed", "failed"].includes(String(status)))
    throw Error("Generated image event has invalid lifecycle")
  if ((status === "completed") !== (images.length > 0))
    throw Error("Generated image lifecycle does not match asset availability")
  if (!images.every((image: unknown) => record(image) && /^[0-9a-f]{64}$/.test(String(image.id))
    && typeof image.mime === "string" && Number.isSafeInteger(image.size) && Number(image.size) > 0))
    throw Error("Generated image event has invalid asset metadata")
  return { id: `generated-image:${owner}:${run}:${event.data.output_item_id}`,
    type: "generated_image", status: status as "running" | "generating" | "completed" | "failed",
    images: images as TImage[] }
}
