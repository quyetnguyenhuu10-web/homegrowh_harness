export type WebSearchEngine = "auto" | "duckduckgo" | "bing" | "google";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  engine: Exclude<WebSearchEngine, "auto">;
}

export interface WebSearchResponse {
  query: string;
  engine: WebSearchEngine;
  engines: Array<Exclude<WebSearchEngine, "auto">>;
  results: WebSearchResult[];
}

export type WebFetchFormat = "markdown" | "text" | "html";

export interface WebLink {
  text: string;
  url: string;
}

export interface WebFetchResponse {
  url: string;
  finalUrl: string;
  title: string | null;
  mime: string;
  bytes: number;
  format: WebFetchFormat;
  content: string;
  links: WebLink[];
}
