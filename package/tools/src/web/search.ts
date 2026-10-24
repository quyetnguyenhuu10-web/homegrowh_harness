import * as cheerio from "cheerio";

import type {
  WebSearchEngine,
  WebSearchResult,
} from "./types.js";

type ConcreteEngine = Exclude<WebSearchEngine, "auto">;

export const SEARCH_MAX_BYTES = 3 * 1024 * 1024;
export const SEARCH_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "Chrome/154.0.0.0 Safari/537.36";

export function buildSearchUrl(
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
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href : null;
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
    if (!href) return undefined;
    const url = usableUrl(decodeDuckDuckGoHref(href));
    const title = cleanText(link.text());
    if (!url || !title) return undefined;

    results.push({
      title,
      url,
      snippet: cleanText($(node).find(".result__snippet").first().text()),
      engine: "duckduckgo",
    });
    return undefined;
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
    if (!href) return undefined;
    const url = usableUrl(decodeBingHref(href));
    const title = cleanText(link.text());
    if (!url || !title) return undefined;

    results.push({
      title,
      url,
      snippet: cleanText($(node).find(".b_caption p, .b_snippet").first().text()),
      engine: "bing",
    });
    return undefined;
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
    if (!heading.length) return undefined;

    const href = $(node).attr("href");
    if (!href) return undefined;
    const url = usableUrl(decodeGoogleHref(href));
    const title = cleanText(heading.text());
    if (!url || !title) return undefined;

    const host = new URL(url).hostname;
    if (host.endsWith("google.com") || seen.has(url)) return undefined;
    seen.add(url);

    const container = $(node).closest(".g, [data-snhf], div").first();
    const snippet = cleanText(
      container.find(".VwiC3b, .lEBKkf, [data-sncf], span").first().text(),
    );
    results.push({ title, url, snippet, engine: "google" });
    return undefined;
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

/** Parse one completed engine response; HTTP and retry policy belong to Public. */
export function parseSearchResponse(
  engine: ConcreteEngine,
  html: string,
  maxResults: number,
): WebSearchResult[] {
  if (looksBlocked(html)) {
    throw new Error(engine + " returned an anti-bot page");
  }
  return parserFor(engine)(html, maxResults);
}
