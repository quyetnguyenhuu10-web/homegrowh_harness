import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/openai_executable_tool.js";
import { requireArguments, type ToolExecutionContext } from "../_shared/native_tool.js";
import { readLocalImage } from "../image_asset/read_local.js";
import { fetchRemoteImage } from "../image_asset/fetch_remote.js";
import { inspectImage } from "../image_asset/inspect.js";
import { snapshotImage } from "../image_asset/snapshot.js";
import { MAX_IMAGE_BYTES } from "../image_asset/types.js";

export async function executeViewImageToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, "view_image");
  const hasPath = Object.hasOwn(args, "path");
  const hasUrl = Object.hasOwn(args, "url");
  if (hasPath === hasUrl || Object.keys(args).some((key) => key !== "path" && key !== "url")) {
    throw { source: "view_image", operation: "validate_arguments", type: "validation_error",
      message: "Exactly one of path or url is required", data: [{ arguments: args }], causes: [] };
  }
  const value = hasPath ? args.path : args.url;
  if (typeof value !== "string" || !value.trim()) {
    throw { source: "view_image", operation: "validate_arguments", type: "validation_error",
      message: "Image path or url must be a non-empty string", data: [{ provided: value }], causes: [] };
  }

  const image = hasPath
    ? { bytes: await readLocalImage(context.repositoryPath, value, MAX_IMAGE_BYTES) }
    : await fetchRemoteImage(value, MAX_IMAGE_BYTES, context.signal);
  const inspected = inspectImage(image.bytes, image.contentType);
  const asset = snapshotImage(image.bytes, inspected);
  // The tool owns its provider-ready content. Generic tool and Session paths
  // preserve this content without inspecting the tool name or decoding bytes.
  // The image is already present in input_image. Model text needs only where
  // the image came from and its useful visual properties, never its hash or
  // encoded payload.
  const metadata = {
    [hasPath ? "path" : "url"]: value,
    mime_type: inspected.mimeType,
    width: inspected.width,
    height: inspected.height,
  };
  return {
    role: "tool",
    tool_call_id: toolCall.id,
    content: [
      { type: "input_text", text: JSON.stringify(metadata) },
      { type: "input_image", image_url: "data:" + asset.mime_type + ";base64," + asset.data_base64 },
    ],
  };
}
