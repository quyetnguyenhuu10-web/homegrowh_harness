import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/tool_types.js";
import { readPositiveInteger, requireArguments, requireString } from "../_shared/native_tool.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import { extractTextFromHtml, convertHtmlToMarkdown } from "../webfetch/html.js";
import { fetchWebfetchBytes } from "../webfetch/http.js";
import type { WebfetchFormat } from "../webfetch/http.contract.js";
import { inspectImage } from "../image_asset/inspect.js";
import { snapshotImage } from "../image_asset/snapshot.js";

/** Project an HTTP image into its model-facing text and vision parts. */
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

export const WEBFETCH_TOOL_NAME = "webfetch";

const DEFAULT_WEBFETCH_TIMEOUT_SECONDS = 30;
const MAX_WEBFETCH_TIMEOUT_SECONDS = 120;

/** Public operation: validate → HTTP leaf → format leaf → correlated result. */
export async function executeWebfetchToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, WEBFETCH_TOOL_NAME);
  const url = requireString(args.url, "url");
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    throw new Error("URL must start with http:// or https://");
  }

  const formatValue =
    args.format === undefined ? "markdown" : requireString(args.format, "format");
  if (formatValue !== "markdown" && formatValue !== "text" && formatValue !== "html") {
    throw new Error('format must be "markdown", "text", or "html"');
  }
  const format: WebfetchFormat = formatValue;
  const timeoutSeconds = Math.min(
    readPositiveInteger(args.timeout, DEFAULT_WEBFETCH_TIMEOUT_SECONDS),
    MAX_WEBFETCH_TIMEOUT_SECONDS,
  );

  const { response, buffer } = await fetchWebfetchBytes(
    url, format, timeoutSeconds, context.signal,
  );
  const contentType = response.headers.get("content-type") ?? "";
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const title = `${url} (${contentType})`;
  if (mime.startsWith("image/")) {
    return webfetchImageResult(toolCall.id, url, mime, new Uint8Array(buffer));
  }

  const content = new TextDecoder().decode(buffer);
  const output =
    format === "html"
      ? content
      : contentType.includes("text/html")
        ? format === "markdown"
          ? convertHtmlToMarkdown(content)
          : extractTextFromHtml(content)
        : content;
  return resultMessage(toolCall, {
    title,
    output,
    metadata: { mime, bytes: buffer.byteLength },
    modelText: `URL: ${response.url || url}\n\n${output}`,
  });
}
