import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { Icon } from "../icons.js"
import { searchModels, type ModelMenuItem } from "./search.js"
import "./styles.css"

export type { ModelMenuItem } from "./search.js"
export { searchModels } from "./search.js"

export type ModelMenuProps = {
  models: readonly ModelMenuItem[]
  selectedModelId?: string
  onSelect(model: ModelMenuItem): void
  onClose?(): void
  maxVisibleModels?: number
  footerContent?: ReactNode
  triggerRef?: RefObject<HTMLElement | null>
}

/**
 * Same visible model-list structure as md_ai/selectors/modelDropup.ts.
 * Model data, search semantics and selection callbacks belong to Harness.
 */
export function ModelMenu(props: ModelMenuProps) {
  if (new Set(props.models.map((item) => item.model_id)).size !== props.models.length) {
    throw Error("menu_model requires unique model_id values")
  }
  const root = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState("")
  const [cursor, setCursor] = useState(() => Math.max(0,
    props.models.findIndex((item) => item.model_id === props.selectedModelId)))
  const filtered = useMemo(() => searchModels(props.models, query), [props.models, query])
  const visible = props.maxVisibleModels === undefined ? filtered
    : filtered.slice(0, Math.max(1, Math.floor(props.maxVisibleModels)))

  useEffect(() => {
    const buttons = root.current?.querySelectorAll<HTMLButtonElement>(".model-dropup__option")
    const initial = Array.from(buttons ?? []).find((button) => button.dataset.modelId === props.selectedModelId)
      ?? buttons?.[0]
    initial?.focus()
  }, [])

  useEffect(() => {
    if (!query) return
    root.current?.querySelector<HTMLButtonElement>(".model-dropup__option")?.focus()
  }, [query])

  useEffect(() => {
    const onOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!root.current?.contains(event.target) && !props.triggerRef?.current?.contains(event.target)) {
        props.onClose?.()
      }
    }
    document.addEventListener("pointerdown", onOutside)
    return () => document.removeEventListener("pointerdown", onOutside)
  }, [props.onClose, props.triggerRef])

  const navigate = useCallback((index: number) => {
    if (!visible.length) return
    const next = (index + visible.length) % visible.length
    setCursor(next)
    const element = root.current?.querySelectorAll<HTMLButtonElement>(".model-dropup__option")[next]
    element?.focus()
    element?.scrollIntoView({ block: "nearest" })
  }, [visible])

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = visible.findIndex((model) => model.model_id ===
      (document.activeElement as HTMLElement)?.dataset?.modelId)
    if (event.key === "Escape") { event.preventDefault(); props.onClose?.(); return }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      navigate((index < 0 ? cursor : index) + (event.key === "ArrowDown" ? 1 : -1))
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault()
      navigate(event.key === "Home" ? 0 : visible.length - 1)
    } else if (event.key === "Enter" && index >= 0) {
      event.preventDefault()
      props.onSelect(visible[index]!)
    } else if (event.key === "Backspace" && query) {
      event.preventDefault()
      setQuery((value) => value.slice(0, -1))
      setCursor(0)
    } else if (!event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1 &&
      !/^(INPUT|TEXTAREA)$/.test((event.target as HTMLElement).tagName)) {
      // Preserve TUI model searching without adding an unrelated search field
      // to md_ai's compact model dropup. Type to filter, Backspace to correct.
      setQuery((value) => value + event.key)
      setCursor(0)
    }
  }

  return <div className="composer-popover model-menu model-dropup" ref={root}
    role="dialog" aria-label="Chọn mô hình" onKeyDown={handleKeys}>
    {query && <div className="model-dropup__query" role="status">
      <Icon name="search" size={14}/><span>{query}</span>
      <button type="button" aria-label="Xóa tìm kiếm" onClick={() => { setQuery(""); setCursor(0) }}>
        <Icon name="close" size={13}/>
      </button>
    </div>}
    <div className="model-dropup__options" role="listbox" aria-label="Danh sách mô hình">
      {visible.map((model, index) => {
        const selected = props.selectedModelId === model.model_id
        return <button type="button" key={model.model_id}
          className={`model-dropup__option model-menu__choice${selected ? " is-selected" : ""}`}
          data-model-id={model.model_id} tabIndex={index === cursor ? 0 : -1}
          role="option" aria-selected={selected}
          onFocus={() => setCursor(index)} onMouseEnter={() => setCursor(index)}
          onClick={() => props.onSelect(model)}>
          <span className="model-dropup__option-copy">
            <span className="model-dropup__option-name">{model.name}</span>
            <span className="model-dropup__option-meta">{model.provider}{model.description ? ` · ${model.description}` : ""}</span>
          </span>
          <Icon name="check" size={16} className="iicon-model-dropup-check"/>
        </button>
      })}
      {visible.length === 0 && <p className="model-dropup__empty">Không tìm thấy mô hình</p>}
    </div>
    {props.footerContent && <div className="model-dropup__reasoning">{props.footerContent}</div>}
  </div>
}
