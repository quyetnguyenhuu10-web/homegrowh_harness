import { useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import type { McpRenderPayload } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- styles are bundled with the renderer
import "./styles.css"

/** MCP connection and tool execution are Session-owned; this leaf only renders. */
export function mcp(payload: McpRenderPayload, status: "running" | "completed" = "completed") {
  return <McpTool payload={payload} status={status}/>
}

export function formatMcpJson(raw: string): string {
  try { return JSON.stringify(JSON.parse(raw) as unknown, null, 4) }
  catch { return raw }
}

function McpTool({ payload, status }: {
  payload: McpRenderPayload; status: "running" | "completed"
}) {
  const [expanded, setExpanded] = useState(false)
  // Format the complete original MCP JSON, without unwrapping any envelope.
  const result = payload.rawResult
  return <section className={`tool-row mcp-tool tone-${status === "running" ? "running" : "neutral"}`}>
    <button type="button" className="tool-header mcp-tool__summary" aria-expanded={expanded} data-tool-default-collapsed="true"
      onClick={() => setExpanded(previous => !previous)}>
      <span className="tool-heading__primary">
        <span className="tool-title">{translate(status === "running" ? "tool.mcp.running" : "tool.mcp.done")}</span>
        <span className="tool-subject" title={payload.mcpName}>{payload.mcpName}</span>
      </span>
      <Icon name="chevron" size={14} className={`mcp-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="mcp-tool__bubble" role="region" aria-label={translate("tool.mcp.result")}>
      {result === null && status === "running"
        ? <span className="mcp-tool__pending">{translate("tool.mcp.waiting")}</span>
        : <pre className="mcp-tool__json"><code>{result === null ? "null" : formatMcpJson(result)}</code></pre>}
    </div>}
  </section>
}
