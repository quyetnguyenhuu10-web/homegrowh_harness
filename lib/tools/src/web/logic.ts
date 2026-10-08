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
import { fetchWeb } from "./fetch.js";
import { searchWeb } from "./search.js";
import type { WebFetchFormat, WebSearchEngine } from "./types.js";

export const WEB_TOOL_NAME = "web";

const SEARCH_ENGINES = new Set<WebSearchEngine>([
  "auto",
  "duckduckgo",
  "bing",
  "google",
]);
const FETCH_FORMATS = new Set<WebFetchFormat>(["markdown", "text", "html"]);

export async function executeWebToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, WEB_TOOL_NAME);
  const action = requireString(args.action, "action");

  if (action === "search") {
    const query = requireString(args.query, "query");
    const engineValue =
      args.engine === undefined ? "auto" : requireString(args.engine, "engine");
    if (!SEARCH_ENGINES.has(engineValue as WebSearchEngine)) {
      throw new Error(
        'engine must be "auto", "duckduckgo", "bing", or "google"',
      );
    }

    const response = await searchWeb({
      query,
      engine: engineValue as WebSearchEngine,
      maxResults: Math.min(readPositiveInteger(args.max_results, 10), 50),
      language:
        args.language === undefined
          ? undefined
          : requireString(args.language, "language"),
      timeoutMs: Math.min(readPositiveInteger(args.timeout, 20), 120) * 1000,
      signal: context.signal,
    });

    return resultMessage(toolCall, {
      action: "search",
      ...response,
    });
  }

  if (action === "fetch") {
    const url = requireString(args.url, "url");
    const formatValue =
      args.format === undefined ? "markdown" : requireString(args.format, "format");
    if (!FETCH_FORMATS.has(formatValue as WebFetchFormat)) {
      throw new Error('format must be "markdown", "text", or "html"');
    }

    const response = await fetchWeb({
      url,
      format: formatValue as WebFetchFormat,
      timeoutMs: Math.min(readPositiveInteger(args.timeout, 30), 120) * 1000,
      maxChars: Math.min(readPositiveInteger(args.max_chars, 120_000), 500_000),
      signal: context.signal,
    });

    return resultMessage(toolCall, {
      action: "fetch",
      ...response,
    });
  }

  throw new Error('action must be "search" or "fetch"');
}
