import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react"
import type { ChatComposerAddItem, ChatComposerItem, ChatContextUsage, ChatInputBuffer } from "./types.js"
import { choicesAt, initialSelection, selectedItems, selectOption, validateComposerItems } from "./composer_state.js"
import { ComposerAddPanel } from "./composer_add_panel.js"
import { ModelMenu } from "../menu_model/menu.public.js"
import { Icon } from "../icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- composer stylesheet is bundled for its side effect
import "./composer.css"

const emptyUsage = {
  value: (): ChatContextUsage => ({ used: null, limit: 1 }),
  subscribe: (_listener: (value: ChatContextUsage) => void) => () => {},
}

export type ChatComposerProps = {
  composerItems: readonly ChatComposerItem[]
  inputBuffer: ChatInputBuffer
  canSend?: boolean
  addPanelItems?: readonly ChatComposerAddItem[]
  onAddPanelSelect?: (id: string) => void
  placeholder?: string
  pinToBottom: () => void
  onPageUp?: () => boolean
  onPageDown?: () => boolean
}

/** Owns menu selection, input state and the send contract, just like TUI. */
export function ChatComposer({ composerItems: items, inputBuffer, canSend = true, addPanelItems = [], onAddPanelSelect,
  placeholder, pinToBottom, onPageUp, onPageDown }: ChatComposerProps) {
  validateComposerItems(items)
  if (addPanelItems.length && !onAddPanelSelect) throw Error("Add panel items require onAddPanelSelect")
  const ids = addPanelItems.map((item) => item.id)
  if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length)
    throw Error("Add panel item IDs must be distinct and non-empty")
  const [selection, setSelection] = useState(() => initialSelection(items))
  const [picker, setPicker] = useState<number | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const composerAreaRef = useRef<HTMLDivElement>(null)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const [text, setText] = useState("")
  const usageItem = items.find((item) => item.kind === "context_window")
  const usageBuffer = usageItem?.kind === "context_window" ? usageItem.usageBuffer : emptyUsage
  const subscribe = useCallback((notify: () => void) => usageBuffer.subscribe(() => notify()), [usageBuffer])
  const getUsage = useCallback(() => usageBuffer.value(), [usageBuffer])
  const usage = useSyncExternalStore(subscribe, getUsage, getUsage)
  const usagePct = usage.used === null ? 0 : Math.min(100, Math.round(usage.used / usage.limit * 100))
  const pickerItem = picker === null ? null : items[picker]
  const choices = picker === null ? [] : choicesAt(items, picker, selection)
  const selectedPickerValue = choices[selection[picker ?? 0] ?? 0]?.value
  const selectedModelId = typeof selectedPickerValue === "string" ? selectedPickerValue : ""
  const modelIndex = items.findIndex((item) => item.kind === "model")
  const accessIndex = items.findIndex((item) => item.kind !== "context_window"
    && item.kind !== "model" && item.placement === "permission")
  const reasoningIndex = items.findIndex((item) => item.kind !== "context_window" && item.id === "reasoning_effort")
  const modelItem = modelIndex >= 0 ? items[modelIndex] : undefined
  const modelLabel = modelItem?.kind === "model"
    ? modelItem.models[selection[modelIndex] ?? 0]?.name ?? "Mô hình" : "Mô hình"
  const accessChoices = accessIndex >= 0 ? choicesAt(items, accessIndex, selection) : []
  const accessItem = accessIndex >= 0 ? items[accessIndex] : undefined
  const accessLabel = accessChoices[selection[accessIndex] ?? 0]?.label ?? ""
  const reasoningChoices = reasoningIndex >= 0 ? choicesAt(items, reasoningIndex, selection) : []
  const reasoningItem = reasoningIndex >= 0 ? items[reasoningIndex] : undefined
  const reasoningLabel = reasoningChoices[selection[reasoningIndex] ?? 0]?.label
  const reasoningDisplay = reasoningLabel ? reasoningLabel.charAt(0).toUpperCase() + reasoningLabel.slice(1) : ""
  const modelDisplayLabel = reasoningLabel ? `${modelLabel} ${reasoningDisplay}` : modelLabel
  const openPicker = (index: number) => {
    setPicker((current) => current === index ? null : index)
  }

  useEffect(() => {
    if (!addOpen) return
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!composerAreaRef.current?.contains(event.target)) setAddOpen(false)
    }
    document.addEventListener("pointerdown", closeOutside)
    return () => document.removeEventListener("pointerdown", closeOutside)
  }, [addOpen])

  const send = () => {
    if (!text.trim() || canSend === false) return
    pinToBottom()
    inputBuffer.push({
      type: "send",
      id: "chat-input-" + crypto.randomUUID(),
      text,
      items: selectedItems(items, selection),
    })
    setText("")
  }
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && event.ctrlKey) {
      event.preventDefault()
      const textarea = event.currentTarget
      const start = textarea.selectionStart
      const end = textarea.selectionEnd
      setText((current) => current.slice(0, start) + "\n" + current.slice(end))
      requestAnimationFrame(() => textarea.setSelectionRange(start + 1, start + 1))
      return
    }
    if (event.key === "Enter" && !event.ctrlKey && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send()
    }
    if (event.key === "Tab" && !event.ctrlKey && !event.altKey) {
      const selectable = items.flatMap((item, index) =>
        item.kind === "context_window" || choicesAt(items, index, selection).length === 0 ? [] : [index])
      if (selectable.length) {
        event.preventDefault()
        const position = picker === null ? -1 : selectable.indexOf(picker)
        const next = picker === null ? (event.shiftKey ? selectable.at(-1) : selectable[0]) :
          selectable[(position + (event.shiftKey ? -1 : 1) + selectable.length) % selectable.length]
        if (next !== undefined) setPicker(next)
      }
    }
    if (event.key === "PageUp" && onPageUp?.()) event.preventDefault()
    if (event.key === "PageDown" && onPageDown?.()) event.preventDefault()
    if (event.key === "Escape") setPicker(null)
  }
  return <div className="composer-area" ref={composerAreaRef}>
    {pickerItem?.kind === "model" && <ModelMenu
      models={pickerItem.models}
      selectedModelId={selectedModelId}
      triggerRef={modelButtonRef}
      onSelect={(model) => {
        const index = picker!
        const selectedModelIndex = choices.findIndex((option) => option.value === model.model_id)
        setSelection((current) => selectOption(items, current, index, selectedModelIndex))
        setPicker(null)
      }}
      onClose={() => { setPicker(null); modelButtonRef.current?.focus() }}
      reasoning={reasoningChoices.length > 0 ? {
        options: reasoningChoices,
        selectedIndex: selection[reasoningIndex] ?? 0,
        defaultIndex: reasoningItem?.kind !== "model" && reasoningItem?.kind !== "context_window"
          ? reasoningItem.dependsOn?.selectedIndexByValue?.[selectedModelId] ?? reasoningItem.selectedIndex ?? 0
          : 0,
        onChange: (index) => setSelection((current) => selectOption(items, current, reasoningIndex, index)),
      } : undefined}
    />}
    {pickerItem && pickerItem.kind !== "model" && <div className={`composer-popover ${picker === accessIndex ? "composer-popover--access" : "composer-popover--other"}`} role="listbox" aria-label={pickerItem.kind === "context_window" ? "Context" : pickerItem.label}>
      <div className="popover-heading">
        <strong>{pickerItem.kind === "context_window" ? "Context" : pickerItem.label}</strong>
        <button type="button" title="Close menu" onClick={() => setPicker(null)}><Icon name="close" size={15}/></button>
      </div>
      <div className="popover-options">
        {choices.map((choice) => {
          const actualIndex = choices.findIndex((candidate) => candidate.value === choice.value)
          const index = picker!
          return <button type="button" key={String(choice.value)}
            className={actualIndex === selection[index] ? "active" : ""}
            onClick={() => {
              setSelection((current) => selectOption(items, current, index, actualIndex))
              setPicker(null)
            }}>
            <span><strong>{choice.label}</strong>{choice.description && <small>{choice.description}</small>}</span>
            {actualIndex === selection[index] && <Icon name="check" size={16}/>}
          </button>
        })}
      </div>
    </div>}
    {addOpen && addPanelItems.length > 0 &&
      <ComposerAddPanel items={addPanelItems} onSelect={(id) => onAddPanelSelect?.(id)}/>}
    <div className="composer-shell chat-composer">
      <textarea className="chat-composer__input" aria-label="Message" value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={keyDown} placeholder={placeholder ?? "Nhắn cho Homegrowh…"} rows={1}/>
      <div className="composer-bottom chat-composer__footer">
        {addPanelItems.length > 0 && <button type="button"
          className="chat-composer__add" aria-label="Add to conversation"
          aria-haspopup="menu" aria-expanded={addOpen} title="Add"
          onClick={() => { setPicker(null); setAddOpen((value) => !value) }}>
          <Icon name="plus" size={18}/>
        </button>}
        {accessIndex >= 0 && accessChoices.length > 0 && <button type="button"
          className="chat-composer__sandbox"
          aria-label={`${accessItem?.kind === "context_window" ? "" : accessItem?.label ?? "Permission"}: ${accessLabel}. Select permission`}
          aria-haspopup="listbox" aria-expanded={picker === accessIndex}
          title={accessLabel} onClick={() => openPicker(accessIndex)}>
          <span className="chat-composer__sandbox-icon">
            <Icon name="shield-question" size={14}/>
          </span>
          <span className="chat-composer__sandbox-label">{accessLabel}</span>
          <Icon name="chevron-up" size={13} className="chat-composer__sandbox-chevron"/>
        </button>}
        <div className="chat-composer__model-cluster">
          <span className="chat-composer__context-meter"
            data-state={usage.used === null ? "unavailable" : usagePct >= 100 ? "full" : usagePct >= 85 ? "high" : "normal"}
            role="img" aria-label={usage.used === null ? "Context chưa có dữ liệu" : `Context: ${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} (${usagePct}%)`}
            title={usage.used === null ? "Context chưa có dữ liệu" : `${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} tokens`}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle className="chat-composer__context-meter-track" cx="12" cy="12" r="9" pathLength="100"/>
              <circle className="chat-composer__context-meter-value" cx="12" cy="12" r="9" pathLength="100"
                strokeDasharray="100" strokeDashoffset={100 - usagePct}/>
            </svg>
          </span>
          {modelIndex >= 0 && <button type="button" ref={modelButtonRef} className="chat-composer__model"
            aria-label={`Chọn mô hình, hiện tại ${modelDisplayLabel}`} aria-haspopup="dialog"
            aria-expanded={picker === modelIndex} title={modelDisplayLabel} onClick={() => openPicker(modelIndex)}>
            <span className="chat-composer__model-label">{modelLabel}</span>
            {reasoningLabel && <span className="chat-composer__reasoning-label">{reasoningDisplay}</span>}
            <Icon name="chevron-up" size={13} className="chat-composer__model-chevron"/>
          </button>}
        </div>
        <button className="send-button chat-composer__send" type="button" onClick={send}
          disabled={!text.trim() || canSend === false} aria-label="Send message">
          <Icon name="arrow" size={17}/>
        </button>
      </div>
    </div>
  </div>
}
