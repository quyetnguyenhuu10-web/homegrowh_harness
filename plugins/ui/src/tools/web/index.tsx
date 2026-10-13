import { useState } from "react"
import { CodePane, ToolFailure, ToolFrame } from "../common.js"
export type WebAction = "search" | "fetch"
export type WebSearchResult = { title: string; url: string; snippet: string; engine: "duckduckgo" | "bing" | "google" }
export type WebSearchResponse = { action: "search"; query: string; engine: string; engines: string[]; results: WebSearchResult[] }
export type WebFetchResponse = { action: "fetch"; url: string; finalUrl: string; title: string | null; mime: string; bytes: number; format: string; content: string; links: { text: string; url: string }[] }
export type WebResult = WebSearchResponse | WebFetchResponse
const clean = (value: string) => value.replace(/\s+/g, " ").trim()

/** Same TUI web(action, target, success, result, failureMessage). */
export function web(action: WebAction, target: string, success: boolean, result: WebResult | null, failureMessage = "") {
  return <WebRenderer action={action} target={target} success={success} result={result} failureMessage={failureMessage}/>
}

function WebRenderer({ action, target, success, result, failureMessage }: {
  action: WebAction; target: string; success: boolean; result: WebResult | null; failureMessage: string
}) {
  const [showMore, setShowMore] = useState(false)
  const [linksExpanded, setLinksExpanded] = useState(false)
  const isSearch = action === "search"
  const search = isSearch && result?.action === "search" ? result : null
  const fetch = !isSearch && result?.action === "fetch" ? result : null
  const preview = !success ? <ToolFailure message={failureMessage || "web tool failed"}/> : search
    ? <div className="tool-preview__web">
      {search.results.length > 0 ? <>
        <span className="tool-preview__web-title">{search.results[0]?.title || search.results[0]?.url}</span>
        <span className="tool-preview__web-url">{search.results[0]?.url}</span>
        {search.results[0]?.snippet && <span className="tool-preview__web-snippet">{clean(search.results[0].snippet)}</span>}
      </> : <span>No results returned</span>}
    </div>
    : fetch ? <div className="tool-preview__web">
      <span className="tool-preview__web-title">{fetch.title || fetch.finalUrl || target}</span>
      <span className="tool-preview__web-snippet">{clean(fetch.content).slice(0, 180)}</span>
    </div> : null
  return <ToolFrame title={isSearch ? "Search the web" : "Read web page"} icon="globe"
    subject={isSearch ? target : (fetch?.title || target)}
    outcome={success ? isSearch ? `${search?.results.length ?? 0} results` : `${fetch?.bytes ?? 0} bytes` : "Error"}
    failed={!success} preview={preview} collapsible={success && !!result}>
    {success && <>
      {isSearch && search && <div className="tool-web-results">
        {search.results.slice(0, showMore ? search.results.length : 5).map((entry, index) =>
          <div className="tool-web-result" key={index}>
            <div>{index + 1}. {entry.title || entry.url}</div>
            <a href={entry.url} target="_blank" rel="noopener noreferrer">{entry.url}</a>
            {entry.snippet && <div className="tool-web-snippet">{clean(entry.snippet)}</div>}
          </div>)}
        {search.results.length > 5 && <button type="button" className="tool-inline-button" onClick={() => setShowMore((v) => !v)}>
          {showMore ? "Show less" : `Show ${search.results.length - 5} more`}
        </button>}
      </div>}
      {fetch && <div className="tool-web-fetch">
        {fetch.title && <div>{fetch.title}</div>}
        <div className="tool-technical">URL: {fetch.url} · {fetch.mime} · {fetch.bytes} bytes</div>
        {fetch.finalUrl && fetch.finalUrl !== fetch.url && <div>Final: {fetch.finalUrl}</div>}
        <CodePane content={fetch.content.slice(0, 4000)}/>
        {!!fetch.links.length && <button type="button" className="tool-inline-button" onClick={() => setLinksExpanded((v) => !v)}>
          {fetch.links.length} links discovered
        </button>}
        {linksExpanded && fetch.links.map((link, i) => <a key={i} href={link.url} target="_blank" rel="noopener noreferrer">{link.text || link.url}</a>)}
      </div>}
    </>}
  </ToolFrame>
}
