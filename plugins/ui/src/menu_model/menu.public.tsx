import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { Icon } from "../icons.js"
import { searchModels, type ModelMenuItem } from "./search.js"
import "./styles.css"

export type { ModelMenuItem } from "./search.js"
export { searchModels } from "./search.js"

export type ModelMenuProps = {
  models: readonly ModelMenuItem[]
  selectedModelId?: string
  onSelect: (model: ModelMenuItem) => void
  onClose?: () => void
  maxVisibleModels?: number
  footerContent?: ReactNode
  triggerRef?: RefObject<HTMLElement | null>
  reasoning?: {
    options: readonly { label: string }[]
    selectedIndex: number
    defaultIndex: number
    onChange: (index: number) => void
  }
}

/**
 * Compact reasoning panel, with a model selector that expands the existing
 * searchable model list. Model and reasoning values remain caller-owned.
 */
export function ModelMenu(props: ModelMenuProps) {
  if (new Set(props.models.map((item) => item.model_id)).size !== props.models.length) {
    throw Error("menu_model requires unique model_id values")
  }
  const root = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState("")
  const [modelsOpen, setModelsOpen] = useState(() => props.reasoning === undefined)
  const [cursor, setCursor] = useState(() => Math.max(0,
    props.models.findIndex((item) => item.model_id === props.selectedModelId)))
  const filtered = useMemo(() => searchModels(props.models, query), [props.models, query])
  const visible = props.maxVisibleModels === undefined ? filtered
    : filtered.slice(0, Math.max(1, Math.floor(props.maxVisibleModels)))
  const modelName = props.models.find((item) => item.model_id === props.selectedModelId)?.name ?? "Chọn mô hình"
  const reasoning = props.reasoning
  const reasoningCount = reasoning?.options.length ?? 0
  const reasoningValue = reasoning?.options[reasoning.selectedIndex]?.label ?? ""
  const reasoningFill = reasoningCount > 1 ? reasoning!.selectedIndex / (reasoningCount - 1) * 100 : 0

  useEffect(() => {
    if (modelsOpen) {
      const buttons = root.current?.querySelectorAll<HTMLButtonElement>(".model-dropup__option")
      const initial = Array.from(buttons ?? []).find((button) => button.dataset.modelId === props.selectedModelId)
        ?? buttons?.[0]
      initial?.focus()
    } else {
      root.current?.querySelector<HTMLButtonElement>(".model-dropup__selected-model")?.focus()
    }
  }, [modelsOpen, props.selectedModelId])

  useEffect(() => {
    if (!query || !modelsOpen) return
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
    if (event.key === "Escape") { event.preventDefault(); props.onClose?.(); return }
    if (event.target instanceof HTMLInputElement) return
    if (!modelsOpen) {
      if (event.key === "ArrowDown" && event.target instanceof HTMLButtonElement) {
        event.preventDefault()
        setModelsOpen(true)
      }
      return
    }
    const activeId = document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset.modelId : undefined
    const index = visible.findIndex((model) => model.model_id === activeId)
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      navigate((index < 0 ? cursor : index) + (event.key === "ArrowDown" ? 1 : -1))
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault()
      navigate(event.key === "Home" ? 0 : visible.length - 1)
    } else if (event.key === "Enter" && index >= 0) {
      event.preventDefault()
      const chosen = visible[index]
      if (chosen) props.onSelect(chosen)
    } else if (event.key === "Backspace" && query) {
      event.preventDefault()
      setQuery((value) => value.slice(0, -1))
      setCursor(0)
    } else if (!event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1 &&
      !(event.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(event.target.tagName))) {
      // Preserve TUI model searching without adding an unrelated search field
      // to md_ai's compact model dropup. Type to filter, Backspace to correct.
      setQuery((value) => value + event.key)
      setCursor(0)
    }
  }

  return <div className="composer-popover model-menu model-dropup" ref={root}
    role="dialog" aria-label="Mô hình và mức suy luận" onKeyDown={handleKeys}
    data-model-list-open={modelsOpen}>
    <div className="model-dropup__controls">
      <div className="model-dropup__top">
        <div className="model-dropup__selection">
          {reasoning && reasoningCount > 0 && <span className="model-dropup__effort" aria-live="polite">
            {reasoningValue.charAt(0).toUpperCase() + reasoningValue.slice(1)}
          </span>}
          <button type="button" className="model-dropup__selected-model"
            aria-label={`Chọn mô hình, hiện tại ${modelName}`} aria-expanded={modelsOpen}
            aria-controls="model-dropup-choices"
            onClick={() => { setModelsOpen((open) => !open); setQuery(""); setCursor(0) }}>
            <span>{modelName}</span><Icon name="chevron-right" size={13}/>
          </button>
        </div>
        {reasoning && reasoningCount > 0 && <button type="button" className="model-dropup__reset"
          title="Đặt lại mức suy luận" aria-label="Đặt lại mức suy luận"
          disabled={reasoning.selectedIndex === reasoning.defaultIndex}
          onClick={() => reasoning.onChange(reasoning.defaultIndex)}>
          <Icon name="rotate-ccw" size={17}/>
        </button>}
      </div>
      {reasoning && reasoningCount > 0 && <div className="model-dropup__slider"
        style={{ background: `linear-gradient(to right, #3788ff ${reasoningFill}%, #414141 ${reasoningFill}%)` }}>
        <div className="model-dropup__stops" aria-hidden="true">
          {reasoning.options.map((choice, index) =>
            <span key={index} className={index <= reasoning.selectedIndex ? "is-filled" : ""}
              title={choice.label}/>)}
        </div>
        <input type="range" min={0} max={reasoningCount - 1} step={1}
          value={reasoning.selectedIndex} disabled={reasoningCount === 1}
          aria-label="Mức suy luận" aria-valuetext={reasoningValue}
          onChange={(event) => reasoning.onChange(Number(event.currentTarget.value))}/>
      </div>}
      {props.footerContent}
    </div>
    {modelsOpen && <>
    {query && <div className="model-dropup__query" role="status">
      <Icon name="search" size={14}/><span>{query}</span>
      <button type="button" aria-label="Xóa tìm kiếm" onClick={() => { setQuery(""); setCursor(0) }}>
        <Icon name="close" size={13}/>
      </button>
    </div>}
    <div className="model-dropup__options" id="model-dropup-choices" role="listbox" aria-label="Danh sách mô hình">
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
    </>}
  </div>
}
