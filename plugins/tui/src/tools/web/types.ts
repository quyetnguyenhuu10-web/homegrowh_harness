export type WebSearchEngine = "auto" | "duckduckgo" | "bing" | "google"
export type ConcreteWebSearchEngine = Exclude<WebSearchEngine, "auto">
export type WebFetchFormat = "markdown" | "text" | "html"
export type WebAction = "search" | "fetch"

export type WebSearchResult = {
  title: string
  url: string
  snippet: string
  engine: ConcreteWebSearchEngine
}

export type WebSearchResponse = {
  action: "search"
  query: string
  engine: WebSearchEngine
  engines: ConcreteWebSearchEngine[]
  results: WebSearchResult[]
}

export type WebLink = {
  text: string
  url: string
}

export type WebFetchResponse = {
  action: "fetch"
  url: string
  finalUrl: string
  title: string | null
  mime: string
  bytes: number
  format: WebFetchFormat
  content: string
  links: WebLink[]
}

export type WebResult = WebSearchResponse | WebFetchResponse

