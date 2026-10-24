import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import {
  readPositiveInteger,
  requireArguments,
  requireString,
  resultMessage,
  type ToolExecutionContext,
} from "../_shared/native_tool.js";
import { extractTextFromHtml, convertHtmlToMarkdown } from "./html.js";
import { fetchWebfetchBytes, type WebfetchFormat } from "./http.js";
import { webfetchImageResult } from "./image_result.js";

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
