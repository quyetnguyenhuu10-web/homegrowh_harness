import { inspectImage } from "../image_asset/inspect.js";
import { snapshotImage } from "../image_asset/snapshot.js";
import type { OpenAIToolResultMessage } from "../_shared/tool_types.js";

/** HTTP image bytes must be a real vision part, not a text-only success notice. */
export function webfetchImageResult(callId: string, url: string, mime: string,
  bytes: Uint8Array): OpenAIToolResultMessage {
  const inspection = inspectImage(bytes, mime);
  const snapshot = snapshotImage(bytes, inspection);
  return {
    role: "tool", tool_call_id: callId,
    content: [
      { type: "input_text", text: JSON.stringify({
        url, mime_type: inspection.mimeType, width: inspection.width, height: inspection.height,
      }) },
      { type: "input_image", image_url: `data:${snapshot.mime_type};base64,${snapshot.data_base64}` },
    ],
  };
}
