import type { WebFetchResponse, WebSearchResponse } from "./types.js";

/** Compact text for the model; the renderer keeps the original structured response. */
export function webSearchModelText(response: WebSearchResponse): string {
  const lines = [`Search: ${response.query}`, `Results: ${response.results.length}`];
  for (const [index, result] of response.results.entries()) {
    lines.push("", `${index + 1}. ${result.title}`, `URL: ${result.url}`);
    if (result.snippet) lines.push(result.snippet);
  }
  return lines.join("\n");
}

export function webFetchModelText(response: WebFetchResponse): string {
  const lines = [`URL: ${response.finalUrl}`];
  if (response.finalUrl !== response.url) lines.push(`Requested URL: ${response.url}`);
  if (response.title) lines.push(`Title: ${response.title}`);
  lines.push("", response.content);
  const links = response.links.filter(link => link.url).slice(0, 50);
  if (links.length) {
    lines.push("", `Links (${links.length} of ${response.links.length}):`);
    for (const link of links) lines.push(`- ${link.text ? `${link.text}: ` : ""}${link.url}`);
  }
  return lines.join("\n");
}
