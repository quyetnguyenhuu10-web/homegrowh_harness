import { ToolFrame } from "../presentation.shared_leaf.js"
import { Icon } from "../../icons.js"
import type { WebAction, WebResult } from "../../tool_renderer.types.js"
export type { WebAction, WebSearchResult, WebSearchResponse, WebFetchResponse, WebResult } from "../../tool_renderer.types.js"

function linkHref(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined
  } catch {
    return undefined
  }
}

/** Render the requested web action and its available result data. */
export function web(action: WebAction, target: string, result: WebResult | null,
  status: "running" | "completed" = "completed") {
  return <WebRenderer action={action} target={target} result={result} status={status}/>
}

function WebRenderer({ action, target, result, status }: {
  action: WebAction; target: string; result: WebResult | null
  status: "running" | "completed"
}) {
  if (action === "search") {
    const search = result?.action === "search" ? result : null
    return <ToolFrame title={status === "running" ? "Searching the web for" : "Searched the web for"}
      icon="globe" status={status} showSpinner={false}
      subject={`${search?.query || target}${search ? ` (found ${search.results.length} results)` : ""}`}/>
  }
  const fetch = result?.action === "fetch" ? result : null
  const url = target || fetch?.url || ""
  const href = linkHref(url)
  // ToolFrame uses a disabled button for static tool rows. A link nested
  // inside that button cannot be activated, so this row has a div header.
  return <section className={`tool-row web-fetch-tool tone-${status === "running" ? "running" : "neutral"}`}>
    <div className="tool-header">
      <span className="tool-indicator" data-tool-icon="globe"><Icon name="globe" size={15}/></span>
      <span className="tool-heading">
        <span className="tool-heading__primary">
          <span className="tool-title">{status === "running" ? "Reading the web page" : "Read the web page"}</span>
          {href
            ? <a className="tool-subject web-fetch-tool__link"
              href={href} target="_blank" rel="noopener noreferrer" title={url}>{url}</a>
            : <span className="tool-subject">{url}</span>}
        </span>
      </span>
    </div>
  </section>
}
