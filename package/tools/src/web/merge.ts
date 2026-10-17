import type { WebSearchResult } from "./types.js";

function canonicalUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (key.startsWith("utm_") || key === "gclid" || key === "fbclid" || key === "ref") {
      url.searchParams.delete(key);
    }
  }
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
  return url.href;
}

/** Pure leaf: deduplicate and interleave completed search result groups. */
export function mergeResults(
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
