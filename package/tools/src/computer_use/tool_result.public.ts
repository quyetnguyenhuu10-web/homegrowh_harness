import { inspectImage } from "../image_asset/inspect.js";
import { snapshotImage } from "../image_asset/snapshot.js";
import { isHHError, toolError } from "../_shared/tool_error.shared_leaf.js";
import type { HHError } from "../_shared/tool_error.contract.js";
import { toolResult } from "../_shared/tool_result.shared_leaf.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/tool_types.js";
import type { ComputerUseOutcome } from "./tool_result.contract.js";


/** Public composition of trusted Broker result, image inspection and provider projection. */
export type { ComputerUseOutcome } from "./tool_result.contract.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectionError(message: string, causes: HHError[] = []): HHError {
  return {
    source: "computer_use", operation: "project_tool_result", type: "protocol_error",
    message, data: [], causes,
  };
}

/**
 * Convert a trusted Computer Use Broker outcome into the SAME provider-ready
 * tool_result format as view_image: input_text metadata + input_image data URL.
 *
 * Call ONLY after the Session has approved and the Broker has authorized and
 * performed the operation. It must not alter grants, create files, or contact
 * the native worker. Session persists/forwards the resulting content normally.
 */
export function computerUseToolResult(
  toolCall: OpenAIFunctionToolCall,
  outcome: ComputerUseOutcome,
): OpenAIToolResultMessage {
  if (!toolCall || typeof toolCall.id !== "string" || toolCall.id.length === 0) {
    throw new TypeError("ComputerUse tool result requires its original call ID");
  }
  const fail = (error: HHError): OpenAIToolResultMessage =>
    toolResult(toolCall.id, { ok: false, error });
  if (toolCall.type !== "function" || toolCall.function?.name !== "ComputerUse") {
    return fail(projectionError("Expected an approved ComputerUse function call"));
  }
  if (!record(toolCall.function.arguments)) {
    return fail(projectionError("ComputerUse arguments must be an object"));
  }
  if (outcome.error !== null) {
    return fail(isHHError(outcome.error) ? outcome.error :
      projectionError("Broker returned an invalid HHError"));
  }
  const value = outcome.value;
  if (!record(value)) {
    return fail(projectionError("Broker returned a non-object result"));
  }
  const args = toolCall.function.arguments;
  const requiresImage = args.kind === "observe" &&
    (args.mode === "screenshot" || args.mode === "both");
  if (!Object.hasOwn(value, "image")) {
    if (requiresImage) return fail(projectionError("Screenshot observation has no image"));
    return toolResult(toolCall.id, value);
  }
  const image = value.image;
  if (!record(image) || image.mime !== "image/png" || !(image.bytes instanceof Uint8Array)) {
    return fail(projectionError("Computer Use screenshot must contain native binary PNG bytes"));
  }
  try {
    // Validate bytes before encoding. The model receives the original image
    // in input_image, with only its useful dimensions/MIME in text.
    const inspected = inspectImage(image.bytes, image.mime);
    const asset = snapshotImage(image.bytes, inspected);
    const metadata = {
      mime_type: inspected.mimeType,
      width: inspected.width,
      height: inspected.height,
    };
    return {
      role: "tool", tool_call_id: toolCall.id,
      content: [
        { type: "input_text", text: JSON.stringify({ ...value, image: metadata }) },
        { type: "input_image", image_url: "data:" + asset.mime_type + ";base64," + asset.data_base64 },
      ],
    };
  } catch (cause) {
    return fail(projectionError("Computer Use screenshot failed image validation",
      [toolError(cause, "computer_use", "inspect_screenshot")]));
  }
}
