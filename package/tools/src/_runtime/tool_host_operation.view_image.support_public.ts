import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/tool_types.js";
import { requireArguments } from "../_shared/native_tool.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import { readLocalImage } from "../image_asset/read_local.js";
import { fetchRemoteImage } from "../image_asset/fetch_remote.js";
import { inspectImage } from "../image_asset/inspect.js";
import { snapshotImage } from "../image_asset/snapshot.js";
import { MAX_IMAGE_BYTES } from "../image_asset/limits.shared_leaf.js";
import { toolError } from "../_shared/tool_error.shared_leaf.js";

export async function executeViewImageToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, "view_image");
  if (Object.keys(args).length !== 1 || !Array.isArray(args.images)
    || args.images.length < 1 || args.images.length > 100) {
    throw { source: "view_image", operation: "validate_arguments", type: "validation_error",
      message: "images must be an array of 1 to 100 entries", data: [{ arguments: args }], causes: [] };
  }
  const entries: unknown[] = args.images;
  const requests: { key: "path" | "url"; value: string }[] = [];
  for (const [index, entry] of entries.entries()) {
    let key: "path" | "url" | null = null;
    let value: unknown;
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const keys = Object.keys(entry);
      if (keys.length === 1 && keys[0] === "path") {
        key = "path";
        value = "path" in entry ? entry.path : undefined;
      } else if (keys.length === 1 && keys[0] === "url") {
        key = "url";
        value = "url" in entry ? entry.url : undefined;
      }
    }
    if (key === null || typeof value !== "string" || !value.trim()) {
      throw { source: "view_image", operation: "validate_arguments", type: "validation_error",
        message: `images[${index}] must contain exactly one nonempty path or url`,
        data: [{ index, entry }], causes: [] };
    }
    requests.push({ key, value });
  }
  // The tool owns its provider-ready content. Generic tool and Session paths
  // preserve this content without inspecting the tool name or decoding bytes.
  // One text part contains indexed metadata; image parts follow in the same
  // order. Even a single image uses the same images[] representation.
  const images: Record<string, unknown>[] = [];
  const imageParts: { type: "input_image"; image_url: string }[] = [];
  for (const [index, entry] of requests.entries()) {
    const { key, value } = entry;
    const hasPath = key === "path";
    try {
      const image = hasPath
        ? { bytes: await readLocalImage(context.repositoryPath, value, MAX_IMAGE_BYTES) }
        : await fetchRemoteImage(value, MAX_IMAGE_BYTES, context.signal);
      const inspected = inspectImage(image.bytes, image.contentType);
      const asset = snapshotImage(image.bytes, inspected);
      images.push({ index, [key]: value, mime_type: inspected.mimeType,
        width: inspected.width, height: inspected.height });
      imageParts.push({ type: "input_image", image_url: `data:${asset.mime_type};base64,${asset.data_base64}` });
    } catch (error) {
      const original = toolError(error, "view_image", "read_image");
      throw { ...original, data: [{ index, [key]: value }, ...original.data] };
    }
  }
  return {
    role: "tool",
    tool_call_id: toolCall.id,
    content: [{ type: "input_text", text: JSON.stringify({ images }) }, ...imageParts],
  };
}
