import { Icon } from "../icons.js"
import type { ChatComposerAddItem } from "./types.js"
// oxlint-disable-next-line import/no-unassigned-import -- scoped + panel stylesheet
import "./composer_add_panel.css"

/** Presentation only: the caller supplies every entry and owns its action. */
export function ComposerAddPanel({ items, onSelect }: {
  items: readonly ChatComposerAddItem[]
  onSelect(id: string): void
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
    </div>
  </div>
}
