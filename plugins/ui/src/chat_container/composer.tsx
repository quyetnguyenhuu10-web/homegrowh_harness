import { useCallback, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react"
import type { ChatComposerItem, ChatContextUsage, ChatInputBuffer } from "./types.js"
import { choicesAt, initialSelection, selectedItems, selectOption, validateComposerItems } from "./composer_state.js"
import { ModelMenu } from "../menu_model/index.js"
import { Icon } from "../icons.js"
import "./composer.css"

const emptyUsage = {
  value: (): ChatContextUsage => ({ used: null, limit: 1 }),
  subscribe: (_listener: (value: ChatContextUsage) => void) => () => {},
}

export type ChatComposerProps = {
  composerItems: readonly ChatComposerItem[]
  inputBuffer: ChatInputBuffer
  placeholder?: string
  pinToBottom(): void
  onPageUp?(): boolean
  onPageDown?(): boolean
}

/** Owns menu selection, input state and the send contract, just like TUI. */
export function ChatComposer({ composerItems: items, inputBuffer, placeholder, pinToBottom, onPageUp, onPageDown }: ChatComposerProps) {
  validateComposerItems(items)
  const [selection, setSelection] = useState(() => initialSelection(items))
  const [picker, setPicker] = useState<number | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const [text, setText] = useState("")
  const nextInputId = useRef(1)
  const usageItem = items.find((item) => item.kind === "context_window")
  const usageBuffer = usageItem?.kind === "context_window" ? usageItem.usageBuffer : emptyUsage
  const subscribe = useCallback((notify: () => void) => usageBuffer.subscribe(() => notify()), [usageBuffer])
  const getUsage = useCallback(() => usageBuffer.value(), [usageBuffer])
  const usage = useSyncExternalStore(subscribe, getUsage, getUsage)
  const usagePct = usage.used === null ? 0 : Math.min(100, Math.round(usage.used / usage.limit * 100))
  const pickerItem = picker === null ? null : items[picker]
  const choices = picker === null ? [] : choicesAt(items, picker, selection)
  const modelIndex = items.findIndex((item) => item.kind === "model")
  const accessIndex = items.findIndex((item) => item.kind !== "context_window" && item.id === "access")
  const reasoningIndex = items.findIndex((item) => item.kind !== "context_window" && item.id === "reasoning_effort")
  const otherIndexes = items.flatMap((item, index) =>
    item.kind === "context_window" || index === modelIndex || index === accessIndex || index === reasoningIndex
      ? [] : [index])
  const modelItem = modelIndex >= 0 ? items[modelIndex] : undefined
  const modelLabel = modelItem?.kind === "model"
    ? modelItem.models[selection[modelIndex] ?? 0]?.name ?? "Mô hình" : "Mô hình"
  const accessChoices = accessIndex >= 0 ? choicesAt(items, accessIndex, selection) : []
  const accessValue = String(accessChoices[selection[accessIndex] ?? 0]?.value ?? "")
  const accessLabel = accessValue === "approval_required" ? "Luôn hỏi"
    : accessValue === "full_access" ? "Toàn quyền"
      : accessValue === "read_only" ? "Chỉ đọc"
        : accessChoices[selection[accessIndex] ?? 0]?.label ?? "Quyền"
  const accessMode = accessValue === "full_access" ? "full"
    : accessValue === "read_only" ? "read" : "ask"
  const reasoningChoices = reasoningIndex >= 0 ? choicesAt(items, reasoningIndex, selection) : []
  const reasoningLabel = reasoningChoices[selection[reasoningIndex] ?? 0]?.label
  const reasoningDisplay = reasoningLabel ? reasoningLabel.charAt(0).toUpperCase() + reasoningLabel.slice(1) : ""
  const modelDisplayLabel = reasoningLabel ? `${modelLabel} ${reasoningDisplay}` : modelLabel
  const openPicker = (index: number) => {
    setAddOpen(false)
    setPicker((current) => current === index ? null : index)
  }

  const send = () => {
    if (!text.trim()) return
    pinToBottom()
    inputBuffer.push({
      type: "send",
      id: "chat-input-" + nextInputId.current++,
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
        const next = picker === null ? (event.shiftKey ? selectable.at(-1)! : selectable[0]!) :
          selectable[(position + (event.shiftKey ? -1 : 1) + selectable.length) % selectable.length]
        setPicker(next)
      }
    }
    if (event.key === "PageUp" && onPageUp?.()) event.preventDefault()
    if (event.key === "PageDown" && onPageDown?.()) event.preventDefault()
    if (event.key === "Escape") { setPicker(null); setAddOpen(false) }
  }
  return <div className="composer-area">
    {pickerItem?.kind === "model" && <ModelMenu
      models={pickerItem.models}
      selectedModelId={String(choices[selection[picker ?? 0] ?? 0]?.value ?? "")}
      triggerRef={modelButtonRef}
      onSelect={(model) => {
        const index = picker!
        const modelIndex = choices.findIndex((option) => option.value === model.model_id)
        setSelection((current) => selectOption(items, current, index, modelIndex))
        setPicker(null)
      }}
      onClose={() => { setPicker(null); modelButtonRef.current?.focus() }}
      footerContent={reasoningChoices.length > 0 && <div className="composer-reasoning-editor"
        onKeyDown={(event) => event.stopPropagation()}>
        <span className="composer-reasoning-editor__label">Reasoning effort</span>
        <div className="composer-reasoning-editor__options" role="group" aria-label="Reasoning effort">
          {reasoningChoices.map((choice, index) => <button type="button" key={String(choice.value)}
            aria-pressed={selection[reasoningIndex] === index}
            className={selection[reasoningIndex] === index ? "is-selected" : ""}
            onClick={() => setSelection((current) => selectOption(items, current, reasoningIndex, index))}>
            {choice.label}
          </button>)}
        </div>
      </div>}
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
    {addOpen && <div className="composer-popover composer-popover--add" role="dialog" aria-label="Tích hợp">
      <div className="popover-heading"><strong>Tích hợp</strong>
        <button type="button" aria-label="Đóng tích hợp" onClick={() => setAddOpen(false)}><Icon name="close" size={15}/></button>
      </div>
      {otherIndexes.length > 0 ? <div className="popover-options">
        {otherIndexes.map((index) => <button type="button" key={index} onClick={() => openPicker(index)}>
          <strong>{items[index]?.kind !== "context_window" ? items[index]?.label : ""}</strong>
          <Icon name="chevron" size={14}/>
        </button>)}
      </div> : <p className="composer-add-empty">Các tích hợp chưa được kết nối trong bản demo UI.</p>}
    </div>}
    <div className="composer-shell chat-composer">
      <textarea className="chat-composer__input" aria-label="Message" value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={keyDown} placeholder={placeholder ?? "Nhắn cho Homegrowh…"} rows={1}/>
      <div className="composer-bottom chat-composer__footer">
        <button type="button" className="chat-composer__add" aria-label="Mở tích hợp"
          aria-haspopup="dialog" aria-expanded={addOpen} title="Tích hợp"
          onClick={() => { setPicker(null); setAddOpen((value) => !value) }}>
          <Icon name="plus" size={18}/>
        </button>
        {accessIndex >= 0 && accessChoices.length > 0 && <button type="button"
          className="chat-composer__sandbox" data-mode={accessMode}
          aria-label={`Quyền: ${accessLabel}. Chọn quyền`}
          aria-haspopup="listbox" aria-expanded={picker === accessIndex}
          title={`Quyền: ${accessLabel}`} onClick={() => openPicker(accessIndex)}>
          <span className="chat-composer__sandbox-icon">
            <Icon name={accessMode === "full" ? "folder-check" : "shield-question"} size={14}/>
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
          disabled={!text.trim()} aria-label="Send message">
          <Icon name="arrow" size={17}/>
        </button>
      </div>
    </div>
  </div>
}
