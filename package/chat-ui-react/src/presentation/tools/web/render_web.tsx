import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import type { WebAction, WebResult } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- Web-only heading wrapping
import "./styles.css"
export type { WebAction, WebSearchResult, WebSearchResponse, WebFetchResponse, WebResult } from "../../tool_renderer.types.js";

function linkHref(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined
  } catch {
    return undefined
  }
}

/** The exact BookOpenGlobe20Regular paths supplied for web.fetch in the combined web tool. */
function BookOpenGlobeIcon() {
  return <svg width={15} height={15} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
    <path d="M18 4.5v5.757a5.5 5.5 0 0 0-1-.657V4.5a.5.5 0 0 0-.5-.5H12a1.5 1.5 0 0 0-1.5 1.5v5.225a5.5 5.5 0 0 0-1 1.48V5.5A1.5 1.5 0 0 0 8 4H3.5a.5.5 0 0 0-.5.5v11a.5.5 0 0 0 .5.5H8c.432 0 .822-.183 1.095-.475q.104.543.308 1.045c-.4.271-.883.43-1.403.43H3.5A1.5 1.5 0 0 1 2 15.5v-11A1.5 1.5 0 0 1 3.5 3H8c.818 0 1.544.393 2 1c.456-.607 1.182-1 2-1h4.5A1.5 1.5 0 0 1 18 4.5"/>
    <path d="M13.01 14c.047-1.128.25-2.123.54-2.85c.167-.417.353-.722.535-.914c.18-.19.32-.236.415-.236s.235.046.415.236c.182.192.368.497.535.914c.29.727.493 1.722.54 2.85zm-.389-3.221q.096-.24.208-.459A4.5 4.5 0 0 0 10.027 14h1.982c.047-1.234.268-2.36.612-3.221m3.757 0a5 5 0 0 0-.208-.459A4.5 4.5 0 0 1 18.972 14H16.99c-.047-1.234-.267-2.36-.612-3.221M16.99 15h1.982a4.5 4.5 0 0 1-2.802 3.68q.112-.218.208-.459c.345-.862.565-1.987.612-3.221m-2.075 3.764c-.18.19-.32.236-.415.236s-.235-.046-.415-.236c-.182-.192-.368-.497-.535-.914c-.29-.727-.493-1.722-.54-2.85h2.98c-.047 1.128-.25 2.123-.54 2.85c-.167.417-.353.722-.535.913M10.027 15a4.5 4.5 0 0 0 2.802 3.68a5 5 0 0 1-.208-.459c-.344-.862-.565-1.987-.612-3.221z"/>
  </svg>
}

/** Web Search and Web Fetch are intentionally heading-only: no result bubble or disclosure. */
export function web(action: WebAction, target: string, result: WebResult | null,
  status: "running" | "completed" = "completed", fromWebTool = false) {
  return <WebRenderer action={action} target={target} result={result} status={status}
    fromWebTool={fromWebTool}/>
}

function WebRenderer({ action, target, result, status, fromWebTool }: {
  action: WebAction; target: string; result: WebResult | null
  status: "running" | "completed"; fromWebTool: boolean
}) {
  const running = status === "running"
  if (action === "search") {
    const search = result?.action === "search" ? result : null
    const completedSearch = !running && search !== null
    const query = search?.query || target
    const title = translate(running ? "tool.web.searchRunning" : "tool.web.searchDone")
    const outcome = completedSearch
      ? translate(search.results.length === 1 ? "tool.web.foundOne" : "tool.web.found",
        { count: search.results.length })
      : null
    return <section className={`tool-row web-tool web-search-tool tone-${running ? "running" : "neutral"}`}>
      <div className="tool-header">
        <span className="tool-indicator" data-tool-icon="globe"><Icon name="globe" size={15}/></span>
        <span className="tool-heading__primary web-tool__copy">
          <span className="tool-title">{title}</span>
          <span className="tool-subject web-search-tool__query" title={query}>{query}</span>
          {outcome !== null && <span className="web-search-tool__count">{outcome}</span>}
        </span>
      </div>
    </section>
  }
  const fetch = result?.action === "fetch" ? result : null
  const url = target || fetch?.url || ""
  const href = linkHref(url)
  return <section className={`tool-row web-tool web-fetch-tool tone-${running ? "running" : "neutral"}`}>
    <div className="tool-header">
      <span className="tool-indicator" data-tool-icon={fromWebTool ? "book-open-globe" : "globe"}>
        {fromWebTool ? <BookOpenGlobeIcon/> : <Icon name="globe" size={15}/>}
      </span>
      <span className="tool-heading__primary web-tool__copy">
        <span className="tool-title">{translate(running ? "tool.web.fetchRunning" : "tool.web.fetchDone")}</span>{" "}
        {href
          ? <a className="tool-subject web-fetch-tool__link" href={href}
            target="_blank" rel="noopener noreferrer" title={url}>{url}</a>
          : <span className="tool-subject">{url}</span>}
      </span>
    </div>
  </section>
}
