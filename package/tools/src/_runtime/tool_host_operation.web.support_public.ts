import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/tool_types.js";
import { readPositiveInteger, requireArguments, requireString } from "../_shared/native_tool.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import { FETCH_USER_AGENT, projectFetchedWeb } from "../web/fetch.js";
import { fetchBytes, requireHttpUrl } from "../web/http.js";
import { mergeResults } from "../web/merge.js";
import { webFetchModelText, webSearchModelText } from "../web/model_text.js";
import { buildSearchUrl, parseSearchResponse, SEARCH_MAX_BYTES, SEARCH_USER_AGENT } from "../web/search.js";
import type {
  WebFetchFormat, WebSearchEngine, WebSearchResponse, WebSearchResult,
} from "../web/types.js";

export const WEB_TOOL_NAME = "web";

type ConcreteEngine = Exclude<WebSearchEngine, "auto">;

/** Public-owned transport composition: build URL → HTTP leaf → parser leaf. */
async function searchEngine(
  engine: ConcreteEngine,
  query: string,
  maxResults: number,
  language: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const url = buildSearchUrl(engine, query, maxResults, language);
  const { bytes } = await fetchBytes(url, {
    timeoutMs,
    maxBytes: SEARCH_MAX_BYTES,
    signal,
    headers: {
      "User-Agent": SEARCH_USER_AGENT,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      "Accept-Language": language ? language + ",en;q=0.8" : "en-US,en;q=0.9",
    },
  });
  return parseSearchResponse(engine, new TextDecoder().decode(bytes), maxResults);
}

function isSearchEngine(value: string): value is WebSearchEngine {
  return value === "auto" || value === "duckduckgo" || value === "bing" || value === "google";
}
function isFetchFormat(value: string): value is WebFetchFormat {
  return value === "markdown" || value === "text" || value === "html";
}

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
    if (!isSearchEngine(engineValue)) {
      throw new Error(
        'engine must be "auto", "duckduckgo", "bing", or "google"',
      );
    }

    const engine = engineValue;
    const maxResults = Math.min(readPositiveInteger(args.max_results, 10), 50);
    const language = args.language === undefined ? "" : requireString(args.language, "language");
    const timeoutMs = Math.min(readPositiveInteger(args.timeout, 20), 120) * 1000;
    let response: WebSearchResponse;

    // The public tool operation explicitly owns the auto-engine workflow.
    // Each engine request composes independent HTTP + parser leaves, without fallback.
    if (engine !== "auto") {
      const results = await searchEngine(engine, query, maxResults, language, timeoutMs, context.signal);
      response = { query, engine, engines: [engine], results };
    } else {
      const firstEngines: ConcreteEngine[] = ["duckduckgo", "bing"];
      const first = await Promise.allSettled(firstEngines.map((name) =>
        searchEngine(name, query, maxResults, language, timeoutMs, context.signal)));
      const groups: WebSearchResult[][] = [];
      const engines: ConcreteEngine[] = [];
      const errors: unknown[] = [];
      first.forEach((result, index) => {
        const name = firstEngines[index];
        if (result.status === "fulfilled" && result.value.length > 0) {
          groups.push(result.value);
          engines.push(name);
        } else if (result.status === "rejected") {
          errors.push(new Error(name + " search failed", { cause: result.reason }));
        }
      });

      let results = mergeResults(groups, maxResults);
      if (results.length < maxResults) {
        try {
          const google = await searchEngine("google", query, maxResults, language, timeoutMs, context.signal);
          if (google.length > 0) {
            groups.push(google);
            engines.push("google");
            results = mergeResults(groups, maxResults);
          }
        } catch (error) {
          errors.push(new Error("google search failed", { cause: error }));
        }
      }
      if (results.length === 0) {
        throw new AggregateError(errors, errors.length > 0
          ? "All search engines failed: " + errors.map((error) =>
            error instanceof Error ? error.message : String(error)).join("; ")
          : "Search returned no results");
      }
      response = { query, engine: "auto", engines, results };
    }

    return resultMessage(toolCall, {
      action: "search",
      ...response,
      modelText: webSearchModelText(response),
    });
  }

  if (action === "fetch") {
    const url = requireString(args.url, "url");
    const formatValue =
      args.format === undefined ? "markdown" : requireString(args.format, "format");
    if (!isFetchFormat(formatValue)) {
      throw new Error('format must be "markdown", "text", or "html"');
    }

    const requestedUrl = requireHttpUrl(url).href;
    const format = formatValue;
    const maxChars = Math.min(readPositiveInteger(args.max_chars, 120_000), 500_000);
    const { response, bytes } = await fetchBytes(requestedUrl, {
      timeoutMs: Math.min(readPositiveInteger(args.timeout, 30), 120) * 1000,
      signal: context.signal,
      headers: {
        "User-Agent": FETCH_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,text/markdown;q=0.9,*/*;q=0.2",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const projected = projectFetchedWeb(requestedUrl, format, maxChars, response, bytes);

    return resultMessage(toolCall, {
      action: "fetch",
      ...projected,
      modelText: webFetchModelText(projected),
    });
  }

  throw new Error('action must be "search" or "fetch"');
}
