import { Icon } from "../icons.shared_leaf.js"
import type { ChatComposerAddItem } from "./types.contract.js";
// oxlint-disable-next-line import/no-unassigned-import -- scoped + panel stylesheet
import type { ChatComposerMcp } from "./types.contract.js";
// oxlint-disable-next-line import/no-unassigned-import -- scoped + panel stylesheet
import "./composer_add_panel.css"

/** Presentation only: the caller supplies every entry and owns its action. */
export function ComposerAddPanel({ items, onSelect, mcpServers = [], onMcpSelect, mcpLoaded = true,
  mcpLabel = "MCP", noMcpLabel = "No connected MCP servers" }: {
  items: readonly ChatComposerAddItem[]
  onSelect(id: string): void
  mcpServers?: readonly ChatComposerMcp[]
  onMcpSelect?: (server: ChatComposerMcp) => void
  mcpLoaded?: boolean
  mcpLabel?: string
  noMcpLabel?: string
}) {
  return <div className="composer-add-panel" role="menu" aria-label="Add to conversation">
    <div className="composer-add-panel__scroll">
      {items.map((item) => <button key={item.id} type="button" role="menuitem"
        className="composer-add-panel__item" disabled={item.disabled}
        onClick={() => onSelect(item.id)}>
        <span className="composer-add-panel__icon"><Icon name={item.icon} size={18}/></span>
        <span className="composer-add-panel__contents">
          <span className="composer-add-panel__title">{item.label}</span>
          {item.description && <span className="composer-add-panel__description">{item.description}</span>}
        </span>
      </button>)}
      {onMcpSelect && <>
        <div className="composer-add-panel__section-label">{mcpLabel}</div>
        {mcpServers.map(server => <button key={server.serverId} type="button" role="menuitem"
          className="composer-add-panel__item"
          onClick={() => onMcpSelect(server)}>
          <span className="composer-add-panel__icon"><Icon name="plug" size={18}/></span>
          <span className="composer-add-panel__contents">
            <span className="composer-add-panel__title">{server.name}</span>
          </span>
        </button>)}
        {mcpLoaded && mcpServers.length === 0 &&
          <div className="composer-add-panel__empty">{noMcpLabel}</div>}
      </>}
    </div>
  </div>
}
