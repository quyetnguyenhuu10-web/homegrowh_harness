import { useState } from "react"
import type { RenderToolPayloadMap } from "../../tool_renderer.types.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { Icon } from "../../icons.shared_leaf.js"
import { ToolFrame } from "../presentation.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- message bubble presentation
import "./styles.css"

function SendMessage({ payload, status }: {
  payload: RenderToolPayloadMap["SendMessage"]
  status?: "running" | "completed"
}) {
  const [expanded, setExpanded] = useState(false)
  const running = status === "running" || status === undefined && payload.success === undefined
  const targets = payload.conversationIds ?? (payload.conversationId ? [payload.conversationId] : [])
  const deliveries = payload.deliveries ?? []
  const sent = deliveries.filter(item => item.error === null).length
  const failed = payload.success === false || deliveries.length > 0 && sent === 0
  const partial = sent > 0 && sent < deliveries.length
  const title = partial && !running ? translate("tool.sendMessage.partial", { sent, total: deliveries.length })
    : translate(running ? "tool.sendMessage.running" : failed ? "tool.sendMessage.failed" : "tool.sendMessage.done",
      { id: targets.join(", ") })
  // Follow TerminalRun's disclosure pattern: an ellipsized, single-line
  // preview while collapsed, and a naturally sized message bubble when open.
  // This tool never creates its own scroll viewport.
  return <section className={`tool-row shell-tool send-message-tool tone-${running ? "running" : "neutral"}`}
    data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} data-tool-default-collapsed="true" onClick={() => setExpanded(value => !value)}>
      <span className="tool-indicator" data-tool-icon="bots"><Icon name="bots" size={15}/></span>
      <span className="shell-tool__heading send-message__heading">
        <span className="tool-title shell-tool__name">{title}</span>
        {!expanded && <span className="shell-tool__detail send-message__preview">{payload.text}</span>}
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble send-message__details">
      <div className="send-message__bubble">{payload.text}</div>
      {!running && deliveries.length > 0 && <ul className="send-message__deliveries">{deliveries.map(item => <li key={item.conversationId}
        data-delivery-status={item.error ? "failed" : "sent"}>
        <code>{item.value?.conversationId ?? item.conversationId}</code>{" — "}
        {item.error ? String(item.error.message ?? translate("tool.sendMessage.failed", { id: item.conversationId }))
          : translate("tool.sendMessage.done", { id: item.value?.conversationId ?? item.conversationId })}
      </li>)}</ul>}
      {!running && failed && <p className="send-message__error" role="alert">{payload.failureMessage}</p>}
    </div>}
  </section>
}

/** Keep hook ownership in an independent component, not in renderTool(). */
export function sendMessageTool(payload: RenderToolPayloadMap["SendMessage"], status?: "running" | "completed") {
  return <SendMessage payload={payload} status={status}/>
}

export function listConversationsTool(payload: RenderToolPayloadMap["ListConversations"], status?: "running" | "completed") {
  const running = status === "running" || status === undefined && payload.success === undefined
  const failed = payload.success === false
  const title = translate(running ? "tool.listConversations.running" : failed ? "tool.listConversations.failed" : "tool.listConversations.done")
  return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={title} icon="bots" status={running ? "running" : "completed"}
    initiallyOpen={false} collapsible={!running} showSpinner={false}>
    {!running ? failed ? <p className="send-message__error" role="alert">{payload.failureMessage}</p> :
      <table className="conversation-list__table">
        <thead><tr><th>ID</th><th>{translate("tool.listConversations.title")}</th><th>{translate("tool.listConversations.status")}</th></tr></thead>
        <tbody>{(payload.conversations ?? []).map(item => <tr key={item.id}
          data-current-conversation={item.id === payload.currentConversationId ? "true" : undefined}>
          <td><code>{item.id}</code></td><td>{item.title}
            {item.id === payload.currentConversationId && <span className="conversation-list__caller">{translate("tool.listConversations.caller")}</span>}
          </td>
          <td data-session-status={item.status}>{translate(item.status === "active" ? "tool.listConversations.active" : "tool.listConversations.idle")}</td>
        </tr>)}</tbody>
      </table> : null}
  </ToolFrame>
}
