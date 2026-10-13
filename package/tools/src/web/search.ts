import * as cheerio from "cheerio";

import { fetchBytes, requireHttpUrl } from "./http.js";
import type {
  WebSearchEngine,
  WebSearchResponse,
  WebSearchResult,
} from "./types.js";

type ConcreteEngine = Exclude<WebSearchEngine, "auto">;

export interface SearchWebOptions {
  query: string;
  engine?: WebSearchEngine;
  maxResults?: number;
  language?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_RESULTS = 10;
const MAX_RESULTS = 50;
const SEARCH_MAX_BYTES = 3 * 1024 * 1024;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "Chrome/154.0.0.0 Safari/537.36";

function limitOf(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RESULTS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_RESULTS) {
    throw new Error("maxResults must be an integer between 1 and " + MAX_RESULTS);
  }
  return value;
}

function buildSearchUrl(
  engine: ConcreteEngine,
  query: string,
  maxResults: number,
  language: string,
): string {
  if (engine === "duckduckgo") {
    const url = new URL("https://html.duckduckgo.com/html/");
    url.searchParams.set("q", query);
    return url.href;
  }
  if (engine === "bing") {
    const url = new URL("https://www.bing.com/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(maxResults));
    if (language) url.searchParams.set("setlang", language);
    return url.href;
  }

  const url = new URL("https://www.google.com/search");
  url.searchParams.set("q", query);
  url.searchParams.set("num", String(maxResults));
  if (language) url.searchParams.set("hl", language);
  return url.href;
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function usableUrl(value: string): string | null {
  try {
    return requireHttpUrl(value).href;
  } catch {
    return null;
  }
}

function decodeDuckDuckGoHref(value: string): string {
  try {
    const url = new URL(value, "https://duckduckgo.com/");
    const destination = url.searchParams.get("uddg");
    return destination ? decodeURIComponent(destination) : url.href;
  } catch {
    return value;
  }
}

function decodeGoogleHref(value: string): string {
  try {
    const url = new URL(value, "https://www.google.com/");
    if (url.pathname === "/url") {
      return url.searchParams.get("q") ?? url.searchParams.get("url") ?? url.href;
    }
    return url.href;
  } catch {
    return value;
  }
}

function decodeBingHref(value: string): string {
  try {
    const url = new URL(value);
    if (!url.hostname.endsWith("bing.com")) return url.href;
    const encoded = url.searchParams.get("u");
    if (!encoded || !encoded.startsWith("a1")) return url.href;

    const payload = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
    const padding = "=".repeat((4 - (payload.length % 4)) % 4);
    return Buffer.from(payload + padding, "base64").toString("utf8");
  } catch {
    return value;
  }
}

function parseDuckDuckGo(html: string, maxResults: number): WebSearchResult[] {
  const $ = cheerio.load(html);
  const results: WebSearchResult[] = [];

  $(".result").each((_, node) => {
    if (results.length >= maxResults) return false;
    const link = $(node).find(".result__a, .result__title a").first();
    const href = link.attr("href");
    if (!href) return;
    const url = usableUrl(decodeDuckDuckGoHref(href));
    const title = cleanText(link.text());
    if (!url || !title) return;

    results.push({
      title,
      url,
      snippet: cleanText($(node).find(".result__snippet").first().text()),
      engine: "duckduckgo",
    });
  });
  return results;
}

function parseBing(html: string, maxResults: number): WebSearchResult[] {
  const $ = cheerio.load(html);
  const results: WebSearchResult[] = [];

  $("li.b_algo").each((_, node) => {
    if (results.length >= maxResults) return false;
    const link = $(node).find("h2 a").first();
    const href = link.attr("href");
    if (!href) return;
    const url = usableUrl(decodeBingHref(href));
    const title = cleanText(link.text());
    if (!url || !title) return;

    results.push({
      title,
      url,
      snippet: cleanText($(node).find(".b_caption p, .b_snippet").first().text()),
      engine: "bing",
    });
  });
  return results;
}

function parseGoogle(html: string, maxResults: number): WebSearchResult[] {
  const $ = cheerio.load(html);
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();

  $("a").each((_, node) => {
    if (results.length >= maxResults) return false;
    const heading = $(node).find("h3").first();
    if (!heading.length) return;

    const href = $(node).attr("href");
    if (!href) return;
    const url = usableUrl(decodeGoogleHref(href));
    const title = cleanText(heading.text());
    if (!url || !title) return;

    const host = new URL(url).hostname;
    if (host.endsWith("google.com") || seen.has(url)) return;
    seen.add(url);

    const container = $(node).closest(".g, [data-snhf], div").first();
    const snippet = cleanText(
      container.find(".VwiC3b, .lEBKkf, [data-sncf], span").first().text(),
    );
    results.push({ title, url, snippet, engine: "google" });
  });
  return results;
}

function looksBlocked(html: string): boolean {
  const sample = html.slice(0, 12_000).toLowerCase();
  return [
    "unusual traffic",
    "verify you are human",
    "detected unusual traffic",
    "captcha",
    "automated queries",
  ].some((marker) => sample.includes(marker));
}

function parserFor(
  engine: ConcreteEngine,
): (html: string, maxResults: number) => WebSearchResult[] {
  if (engine === "duckduckgo") return parseDuckDuckGo;
  if (engine === "bing") return parseBing;
  return parseGoogle;
}

async function searchEngine(
  engine: ConcreteEngine,
  query: string,
  maxResults: number,
  language: string,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<WebSearchResult[]> {
  const url = buildSearchUrl(engine, query, maxResults, language);
  const { bytes } = await fetchBytes(url, {
    timeoutMs,
    maxBytes: SEARCH_MAX_BYTES,
    signal,
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      "Accept-Language": language ? language + ",en;q=0.8" : "en-US,en;q=0.9",
    },
  });
  const html = new TextDecoder().decode(bytes);
  if (looksBlocked(html)) {
    throw new Error(engine + " returned an anti-bot page");
  }
  return parserFor(engine)(html, maxResults);
}

function canonicalUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (
      key.startsWith("utm_") ||
      key === "gclid" ||
      key === "fbclid" ||
      key === "ref"
    ) {
      url.searchParams.delete(key);
    }
  }
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
  return url.href;
}

function mergeResults(
  groups: WebSearchResult[][],
  maxResults: number,
): WebSearchResult[] {
  const output: WebSearchResult[] = [];
  const urls = new Set<string>();
  const titles = new Set<string>();
  const longest = Math.max(0, ...groups.map((group) => group.length));

  for (let index = 0; index < longest && output.length < maxResults; index += 1) {
    for (const group of groups) {
      const item = group[index];
      if (!item) continue;
      const urlKey = canonicalUrl(item.url);
      const titleKey = item.title.toLowerCase().replace(/\W+/g, " ").trim();
      if (urls.has(urlKey) || titles.has(titleKey)) continue;
      urls.add(urlKey);
      titles.add(titleKey);
      output.push(item);
      if (output.length >= maxResults) break;
    }
  }
  return output;
}

export async function searchWeb(
  options: SearchWebOptions,
): Promise<WebSearchResponse> {
  const query = options.query.trim();
  if (!query) throw new Error("query is required");

  const engine = options.engine ?? "auto";
  const maxResults = limitOf(options.maxResults);
  const language = options.language?.trim() ?? "";

  if (engine !== "auto") {
    const results = await searchEngine(
      engine,
      query,
      maxResults,
      language,
      options.timeoutMs,
      options.signal,
    );
    return { query, engine, engines: [engine], results };
  }

  const firstEngines: ConcreteEngine[] = ["duckduckgo", "bing"];
  const first = await Promise.allSettled(
    firstEngines.map((name) =>
      searchEngine(
        name,
        query,
        maxResults,
        language,
        options.timeoutMs,
        options.signal,
      ),
    ),
  );

  const groups: WebSearchResult[][] = [];
  const engines: ConcreteEngine[] = [];
  const errors: string[] = [];

  first.forEach((result, index) => {
    const name = firstEngines[index]!;
    if (result.status === "fulfilled" && result.value.length > 0) {
      groups.push(result.value);
      engines.push(name);
    } else if (result.status === "rejected") {
      errors.push(name + ": " + String(result.reason));
    }
  });

  let results = mergeResults(groups, maxResults);
  if (results.length < maxResults) {
    try {
      const google = await searchEngine(
        "google",
        query,
        maxResults,
        language,
        options.timeoutMs,
        options.signal,
      );
      if (google.length > 0) {
        groups.push(google);
        engines.push("google");
        results = mergeResults(groups, maxResults);
      }
    } catch (error) {
      errors.push(
        "google: " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  if (results.length === 0) {
    throw new Error(
      errors.length > 0
        ? "All search engines failed: " + errors.join("; ")
        : "Search returned no results",
    );
  }

  return { query, engine: "auto", engines, results };
}
