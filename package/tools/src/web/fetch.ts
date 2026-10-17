import * as cheerio from "cheerio";
import TurndownService from "turndown";

import type {
  WebFetchFormat,
  WebFetchResponse,
  WebLink,
} from "./types.js";

export const FETCH_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "Chrome/154.0.0.0 Safari/537.36";

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function htmlDocumentToReadable(
  html: string,
  finalUrl: string,
  format: WebFetchFormat,
): { title: string | null; content: string; links: WebLink[] } {
  const $ = cheerio.load(html);
  const title =
    cleanText($("title").first().text()) ||
    cleanText($("h1").first().text()) ||
    null;

  $("script, style, noscript, template, svg, canvas, form").remove();
  $("nav, header, footer, aside").remove();

  $("a[href]").each((_, node) => {
    const href = $(node).attr("href");
    if (!href) return;
    try {
      $(node).attr("href", new URL(href, finalUrl).href);
    } catch {
      return;
    }
  });

  const links: WebLink[] = [];
  const seenLinks = new Set<string>();
  $("a[href]").each((_, node) => {
    const href = $(node).attr("href");
    if (!href) return;
    try {
      const url = new URL(href, finalUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      url.hash = "";
      if (seenLinks.has(url.href)) return;
      seenLinks.add(url.href);
      links.push({
        text: cleanText($(node).text()),
        url: url.href,
      });
    } catch {
      return;
    }
  });

  let root = $("body").first();
  let rootLength = cleanText(root.text()).length;
  $("main, article, [role='main']").each((_, node) => {
    const candidate = $(node);
    const candidateLength = cleanText(candidate.text()).length;
    if (candidateLength > rootLength) {
      root = candidate;
      rootLength = candidateLength;
    }
  });

  if (format === "html") {
    return {
      title,
      content: root.html() ?? "",
      links: links.slice(0, 200),
    };
  }

  if (format === "text") {
    return {
      title,
      content: cleanText(root.text()),
      links: links.slice(0, 200),
    };
  }

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  turndown.remove(["script", "style", "noscript"]);

  return {
    title,
    content: turndown.turndown(root.html() ?? ""),
    links: links.slice(0, 200),
  };
}

/** Pure projection of an already-fetched HTTP response; no hidden I/O or retry. */
export function projectFetchedWeb(
  requestedUrl: string,
  format: WebFetchFormat,
  maxChars: number,
  response: Response,
  bytes: Uint8Array,
): WebFetchResponse {
  const finalUrl = response.url || requestedUrl;
  const contentType = response.headers.get("content-type") ?? "";
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const decoded = new TextDecoder().decode(bytes);

  let title: string | null = null;
  let content = decoded;
  let links: WebLink[] = [];

  if (
    mime.includes("html") ||
    decoded.trimStart().toLowerCase().startsWith("<!doctype html")
  ) {
    const readable = htmlDocumentToReadable(decoded, finalUrl, format);
    title = readable.title;
    content = readable.content;
    links = readable.links;
  } else if (
    !mime.startsWith("text/") &&
    !mime.includes("json") &&
    !mime.includes("xml")
  ) {
    throw new Error("Unsupported readable content type: " + (mime || "unknown"));
  }

  if (content.length > maxChars) {
    content = content.slice(0, maxChars) + "\n\n[truncated]";
  }

  return {
    url: requestedUrl,
    finalUrl,
    title,
    mime,
    bytes: bytes.byteLength,
    format,
    content,
    links,
  };
}
