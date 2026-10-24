import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { Icon } from "../icons.js"
import { searchModels, type ModelMenuItem } from "./search.js"
// oxlint-disable-next-line import/no-unassigned-import -- model menu stylesheet is bundled for its CSS side effect
import "./styles.css"

export type { ModelMenuItem } from "./search.js"
export { searchModels } from "./search.js"

type ReasoningNodeStyle = CSSProperties & { "--reasoning-chase-delay": string }

/** The model catalog owns context_limit (tokens). Display that capacity under
 * the name, not provider branding; do not confuse it with live usage. */
function contextLabel(limit: number | undefined): string {
  if (limit === undefined) return "Context chưa xác định"
  if (!Number.isSafeInteger(limit) || limit <= 0) throw Error("Model context_limit must be a positive integer")
  const compact = limit >= 1_000_000 ? `${limit / 1_000_000}M`
    : limit >= 1_000 ? `${limit / 1_000}K` : String(limit)
  return `Context ${compact} tokens`
}

export type ModelMenuProps = {
  models: readonly ModelMenuItem[]
  /** Keep the popup mounted while hidden so opening never waits for catalog data. */
  isOpen?: boolean
  /** Caller owns catalog readiness; false also distinguishes a loaded empty catalog. */
  loading?: boolean
  /** Controlled popups yield their first painted frame before materializing choices. */
  deferContent?: boolean
  reasoningLoading?: boolean
  selectedModelId?: string
  onSelect: (model: ModelMenuItem) => void
  onClose?: () => void
  maxVisibleModels?: number
  footerContent?: ReactNode
  triggerRef?: RefObject<HTMLElement | null>
  /** Ignore pointer actions anywhere in the owning composer, not only this popup. */
  dismissBoundaryRef?: RefObject<HTMLElement | null>
  reasoning?: {
    options: readonly { label: string }[]
    selectedIndex: number
    onChange: (index: number) => void
  }
}

/**
 * Compact reasoning panel, with a model selector that expands the existing
 * searchable model list. Model and reasoning values remain caller-owned.
 */
export function ModelMenu(props: ModelMenuProps) {
  useMemo(() => {
    if (new Set(props.models.map((item) => item.model_id)).size !== props.models.length)
      throw Error("menu_model requires unique model_id values")
  }, [props.models])
  const root = useRef<HTMLDivElement>(null)
  const deferContent = props.deferContent ?? (props.isOpen !== undefined)
  // Materialize the option DOM once. Closing the picker hides it instead of
  // tearing down all model rows and replaying two deferred frames on reopen.
  const [painted, setPainted] = useState(!deferContent)
  const catalogPending = props.loading ?? (props.models.length === 0)
  const pending = catalogPending || (deferContent && !painted)
  useEffect(() => {
    if (!deferContent || painted || props.isOpen === false) return undefined
    let next = 0
    // Two frames on the very first opening only; never again for this menu.
    const first = requestAnimationFrame(() => {
      next = requestAnimationFrame(() => startTransition(() => setPainted(true)))
    })
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(next) }
  }, [deferContent, props.isOpen, painted])
  const [query, setQuery] = useState("")
  const [modelsOpen, setModelsOpen] = useState(true)
  const [cursor, setCursor] = useState(() => Math.max(0,
    props.models.findIndex((item) => item.model_id === props.selectedModelId)))
  const filtered = useMemo(() => pending ? [] : searchModels(props.models, query), [props.models, query, pending])
  const visible = props.maxVisibleModels === undefined ? filtered
    : filtered.slice(0, Math.max(1, Math.floor(props.maxVisibleModels)))
  const modelName = useMemo(() => props.models.length === 0 ? (catalogPending ? "Đang chuẩn bị" : "Chọn mô hình") :
    props.models.find((item) => item.model_id === props.selectedModelId)?.name ?? "Chọn mô hình", [props.models, props.selectedModelId, catalogPending])
  const reasoning = props.reasoning
  const reasoningCount = reasoning?.options.length ?? 0
  const reasoningValue = reasoning?.options[reasoning.selectedIndex]?.label ?? ""
  const reasoningProgress = reasoning && reasoningCount > 1
    ? Math.max(0, Math.min(100, reasoning.selectedIndex / (reasoningCount - 1) * 100)) : 0
  const reasoningAtEnd = reasoningCount > 1 && reasoning?.selectedIndex === reasoningCount - 1
  const previousReasoning = useRef({ modelId: props.selectedModelId, index: reasoning?.selectedIndex ?? 0 })
  const fromIndex = previousReasoning.current.modelId === props.selectedModelId
    ? previousReasoning.current.index : reasoning?.selectedIndex ?? 0
  useLayoutEffect(() => {
    previousReasoning.current = { modelId: props.selectedModelId, index: reasoning?.selectedIndex ?? 0 }
  }, [props.selectedModelId, reasoning?.selectedIndex])
  const chaseDelay = (index: number) => {
    if (!reasoning || index < Math.min(fromIndex, reasoning.selectedIndex)
      || index > Math.max(fromIndex, reasoning.selectedIndex) || fromIndex === reasoning.selectedIndex) return 0
    return Math.round(580 * Math.abs(index - fromIndex) / Math.abs(reasoning.selectedIndex - fromIndex))
  }
  const reasoningNodeStyle = (index: number): ReasoningNodeStyle => ({
    "--reasoning-chase-delay": `${chaseDelay(index)}ms`,
  })

  useEffect(() => {
    if (props.isOpen === false) return undefined
    if (pending) { root.current?.focus(); return undefined }
    if (modelsOpen) {
      const buttons = root.current?.querySelectorAll<HTMLButtonElement>(".model-dropup__option")
      const initial = Array.from(buttons ?? []).find((button) => button.dataset.modelId === props.selectedModelId)
        ?? buttons?.[0]
      initial?.focus()
    } else {
      root.current?.querySelector<HTMLButtonElement>(".model-dropup__selected-model")?.focus()
    }
    return undefined
  }, [modelsOpen, props.selectedModelId, props.isOpen, pending])

  useEffect(() => {
    if (!query || !modelsOpen || props.isOpen === false || pending) return
    root.current?.querySelector<HTMLButtonElement>(".model-dropup__option")?.focus()
  }, [query, modelsOpen, props.isOpen, pending])

  useEffect(() => {
    if (props.isOpen === false) return undefined
    const onOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      const boundary = props.dismissBoundaryRef?.current
      if (!boundary?.contains(event.target) && !root.current?.contains(event.target)
        && !props.triggerRef?.current?.contains(event.target)) {
        props.onClose?.()
      }
    }
    document.addEventListener("pointerdown", onOutside)
    return () => document.removeEventListener("pointerdown", onOutside)
  }, [props.onClose, props.triggerRef, props.dismissBoundaryRef, props.isOpen])

  const navigate = useCallback((index: number) => {
    if (!visible.length) return
    const next = (index + visible.length) % visible.length
    setCursor(next)
    const element = root.current?.querySelectorAll<HTMLButtonElement>(".model-dropup__option")[next]
    element?.focus()
    element?.scrollIntoView({ block: "nearest" })
  }, [visible])

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    // The owning composer only dismisses this panel on its explicit toggle
    // or a pointerdown outside the composer, not when changing an option.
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

  const handleReasoningKeys = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!reasoning) return
    const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? Math.min(reasoningCount - 1, index + 1)
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? Math.max(0, index - 1)
        : event.key === "Home" ? 0 : event.key === "End" ? reasoningCount - 1 : null
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    if (next !== reasoning.selectedIndex) reasoning.onChange(next)
    root.current?.querySelectorAll<HTMLButtonElement>(".model-dropup__reasoning-node")[next]?.focus()
  }

  return <div className="composer-popover model-menu model-dropup" ref={root}
    hidden={props.isOpen === false}
    role="dialog" aria-label="Mô hình và mức suy luận" onKeyDown={handleKeys} tabIndex={-1}
    data-model-list-open={modelsOpen} data-has-reasoning={reasoningCount > 0}
    data-models-pending={pending}>
    {modelsOpen && query && <div className="model-dropup__query" role="status">
        <Icon name="search" size={14}/><span>{query}</span>
        <button type="button" aria-label="Xóa tìm kiếm" onClick={() => { setQuery(""); setCursor(0) }}>
          <Icon name="close" size={13}/>
        </button>
      </div>}
      <div className="model-dropup__options" id="model-dropup-choices" role="listbox" hidden={!modelsOpen}
        aria-label="Danh sách mô hình" aria-busy={pending}>
        {pending ? <div className="model-dropup__skeleton"
          role="status" aria-label="Đang chuẩn bị danh sách mô hình">
          {Array.from({ length: 5 }, (_, index) => <div className="model-dropup__skeleton-row" key={index}>
            <span className="model-dropup__skeleton-name"/><span className="model-dropup__skeleton-meta"/>
          </div>)}
        </div> : visible.map((model, index) => {
          const selected = props.selectedModelId === model.model_id
          return <button type="button" key={model.model_id}
            className={`model-dropup__option model-menu__choice${selected ? " is-selected" : ""}`}
            data-model-id={model.model_id} tabIndex={index === cursor ? 0 : -1}
            role="option" aria-selected={selected}
            onFocus={() => setCursor(index)} onMouseEnter={() => setCursor(index)}
            onClick={() => props.onSelect(model)}>
            <span className="model-dropup__option-copy">
              <span className="model-dropup__option-name">{model.name}</span>
              <span className="model-dropup__option-meta">{contextLabel(model.context_limit)}</span>
            </span>
            <Icon name="check" size={16} className="iicon-model-dropup-check"/>
          </button>
        })}
        {!pending && visible.length === 0 &&
          <p className="model-dropup__empty">{props.models.length ? "Không tìm thấy mô hình" : "Chưa có mô hình"}</p>}
      </div>
    <div className="model-dropup__controls">
      {pending || props.reasoningLoading ? <div className="model-dropup__footer-skeleton"
        role="status" aria-label="Đang tải tùy chọn mô hình">
        <span className="model-dropup__skeleton-name"/>
        <span className="model-dropup__skeleton-meta"/>
        <div>{[0, 1, 2, 3].map(id => <span key={id}/>)}</div>
      </div> : <>
      <div className="model-dropup__top">
        <div className="model-dropup__selection">
          {reasoning && reasoningCount > 0 && <span className="model-dropup__effort" aria-live="polite">
            {reasoningValue.charAt(0).toUpperCase() + reasoningValue.slice(1)}
          </span>}
          <button type="button" className="model-dropup__selected-model"
            aria-label={`Chọn mô hình, hiện tại ${modelName}`} aria-expanded={modelsOpen}
            aria-controls="model-dropup-choices"
            onClick={() => { setModelsOpen((open) => !open); setQuery(""); setCursor(0) }}>
            <span>{modelName}</span><Icon name="chevron" size={13}/>
          </button>
        </div>
      </div>
      {reasoning && reasoningCount > 0 && <div className="model-dropup__reasoning-path"
        role="group" aria-label="Mức suy luận" data-current-label={reasoningValue}
        data-at-end={reasoningAtEnd}>
        <div className="model-dropup__reasoning-track" aria-hidden="true">
          <span className="model-dropup__reasoning-illumination"
            style={{ width: `calc(${reasoningProgress}% + ${30 - reasoningProgress * .3}px)` }}>
            <span className="model-dropup__reasoning-chaser"/>
            <span className="model-dropup__moons">
              {Array.from({ length: 5 }, (_, index) =>
                <svg key={index} className={`model-dropup__moon model-dropup__moon--${index + 1}`}
                  viewBox="0 0 20 20" focusable="false">
                  <path d="M 11 2 A 8 8 0 1 0 17 15 A 7 7 0 0 1 11 2 Z"/>
                </svg>)}
            </span>
          </span>
        </div>
        <span className="model-dropup__reasoning-thumb" aria-hidden="true"
          style={{ left: `calc(${reasoningProgress}% + ${15 - reasoningProgress * .3}px)` }}/>
        {reasoning.options.map((choice, index) =>
          <button key={index} type="button" className="model-dropup__reasoning-node"
            data-filled={index <= reasoning.selectedIndex} data-current={index === reasoning.selectedIndex}
            style={reasoningNodeStyle(index)}
            aria-label={`Mức suy luận: ${choice.label}`} aria-pressed={index === reasoning.selectedIndex}
            title={choice.label} tabIndex={index === reasoning.selectedIndex ? 0 : -1}
            onKeyDown={(event) => handleReasoningKeys(event, index)}
            onClick={() => reasoning.onChange(index)}>
            <span className="model-dropup__reasoning-dot"/>
          </button>)}
      </div>}
      </>}
      {props.footerContent}
    </div>
  </div>
}
