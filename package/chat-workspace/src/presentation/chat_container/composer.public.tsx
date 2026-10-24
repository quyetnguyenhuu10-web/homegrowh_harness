import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type ClipboardEvent, type KeyboardEvent } from "react"
import type { ChatComposerAddItem, ChatComposerItem, ChatContextUsage, ChatInputBuffer, ChatQueuedDrafts, ImageAttachment, WorkspaceAccessApprovalView, ExtensionDeployApprovalView } from "./types.js"
import { choicesAt, initialSelection, selectedItems, selectOption, validateComposerItems } from "./composer_state.js"
import { ComposerAddPanel } from "./composer_add_panel.js"
import { ModelMenu } from "../menu_model/menu.public.js"
import { ComposerToolTray } from "./composer_tool_tray.js"
import type { TodoTask } from "../tool_renderer.types.js"
import type { ActiveConversationSession } from "../navigation/activity.public.js"
import { Icon } from "../icons.js"
import { object } from "../../protocol.public.js"
// oxlint-disable-next-line import/no-unassigned-import -- composer stylesheet is bundled for its side effect
import "./composer.css"

const emptyUsageValue: ChatContextUsage = { used: null, limit: 1 }
const emptyUsage = {
  value: (): ChatContextUsage => emptyUsageValue,
  subscribe: (_listener: (value: ChatContextUsage) => void) => () => {},
}

export type ChatComposerProps = {
  composerItems: readonly ChatComposerItem[]
  inputBuffer: ChatInputBuffer
  queuedDrafts?: ChatQueuedDrafts
  onModelSelectionChange?: (selection: { model_id: string; reasoning_effort?: string }) => void
  onAccessSelectionChange?: (access: string) => void
  onHostLoopbackSelectionChange?: (enabled: boolean) => void
  pendingWorkspaceAccess?: readonly WorkspaceAccessApprovalView[]
  onWorkspaceAccessDecision?: (requestId: string, allow: boolean) => void
  pendingExtensionDeploy?: readonly ExtensionDeployApprovalView[]
  onExtensionDeployDecision?: (requestId: string, allow: boolean) => void
  todoTasks?: readonly TodoTask[]
  activeSession?: ActiveConversationSession | null
  canSend?: boolean
  canCancel?: boolean
  loading?: boolean
  modelCatalogLoading?: boolean
  addPanelItems?: readonly ChatComposerAddItem[]
  onAddPanelSelect?: (id: string) => void
  uploadImage?: (file: File, onProgress: (loaded: number, total: number) => void) => Promise<ImageAttachment>
  onImageError?: (message: string) => void
  placeholder?: string
  pinToBottom: () => void
  onPageUp?: () => boolean
  onPageDown?: () => boolean
}

/** Owns menu selection, input state and the send contract, just like TUI. */
export const ChatComposer = memo(function ChatComposer({ composerItems, inputBuffer, queuedDrafts, onModelSelectionChange, onAccessSelectionChange, onHostLoopbackSelectionChange,
  pendingWorkspaceAccess = [], onWorkspaceAccessDecision, pendingExtensionDeploy = [], onExtensionDeployDecision, todoTasks, activeSession, canSend = true, canCancel = false, loading = false, modelCatalogLoading, addPanelItems = [], onAddPanelSelect,
  uploadImage, onImageError, placeholder, pinToBottom, onPageUp, onPageDown }: ChatComposerProps) {
  // The selector is available before the caller provides its model catalog.
  const items: readonly ChatComposerItem[] = composerItems.some((item) => item.kind === "model")
    ? composerItems : [{ kind: "model", id: "model_id", label: "Model", models: [] }, ...composerItems]
  validateComposerItems(items)
  if (addPanelItems.length && !onAddPanelSelect) throw Error("Add panel items require onAddPanelSelect")
  const ids = addPanelItems.map((item) => item.id)
  if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length)
    throw Error("Add panel item IDs must be distinct and non-empty")
  const [selection, setSelection] = useState(() => initialSelection(items))
  // Extension registration can add/remove model options while the Composer
  // stays mounted. Preserve selection by stable value, NEVER by stale index.
  const previousItems = useRef<readonly ChatComposerItem[]>(items)
  const catalogIdentity = items.map(item => item.kind === "model"
    ? `model:${item.models.map(model => model.model_id).join("\u0000")}`
    : item.kind === "context_window" ? "context" : `${item.id}:${item.options.map(option => String(option.value)).join("\u0000")}`).join("|")
  useEffect(() => {
    const before = previousItems.current
    previousItems.current = items
    setSelection(current => {
      const next = initialSelection(items)
      for (const [index, item] of items.entries()) {
        if (item.kind === "context_window") continue
        const oldIndex = before.findIndex(previous => previous.kind !== "context_window"
          && previous.id === item.id)
        if (oldIndex < 0) continue
        const priorValue = choicesAt(before, oldIndex, current)[current[oldIndex] ?? 0]?.value
        const nextIndex = choicesAt(items, index, next).findIndex(choice => choice.value === priorValue)
        if (nextIndex >= 0) next[index] = nextIndex
      }
      return current.length === next.length && current.every((value, index) => value === next[index])
        ? current : next
    })
  }, [catalogIdentity])
  const [picker, setPicker] = useState<number | null>(null)
  // Model/reasoning selection is an independent, persistent composer panel.
  // Permission and + controls must not dismiss it.
  const [modelOpen, setModelOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const composerAreaRef = useRef<HTMLDivElement>(null)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const [text, setText] = useState("")
  type DraftImage = { key: string; file: File; url: string; progress: number;
    uploading: boolean; attachment?: ImageAttachment; error?: string }
  const [images, setImages] = useState<DraftImage[]>([])
  const imagesRef = useRef<DraftImage[]>([])
  const uploadTasks = useRef(new Map<string, Promise<ImageAttachment | undefined>>())
  const pendingSend = useRef<symbol | null>(null)
  const updateImages = (update: (current: DraftImage[]) => DraftImage[]) => {
    imagesRef.current = update(imagesRef.current)
    setImages(imagesRef.current)
  }
  const [sendingImages, setSendingImages] = useState(false)
  const [sendingText, setSendingText] = useState(false)
  const [imageFailure, setImageFailure] = useState("")
  const imagePicker = useRef<HTMLInputElement>(null)
  const imageActions: readonly ChatComposerAddItem[] = uploadImage
    ? [{ id: "__attach_image", label: "Thêm ảnh", description: "Tải lên từ máy tính", icon: "image" }, ...addPanelItems]
    : addPanelItems
  const failure = (message: string) => { setImageFailure(message); onImageError?.(message) }
  const attach = (incoming: readonly File[]) => {
    if (pendingSend.current !== null || !uploadImage || !incoming.length) return
    if (imagesRef.current.length + incoming.length > 10) {
      failure("Mỗi lần chỉ được gửi tối đa 10 ảnh.")
      return
    }
    const drafts: DraftImage[] = incoming.map(file => ({ key: crypto.randomUUID(), file,
      url: URL.createObjectURL(file), progress: 0, uploading: true }))
    updateImages(previous => [...previous, ...drafts])
    setImageFailure(imagesRef.current.find(image => image.error)?.error ?? "")
    for (const image of drafts) {
      // Start on selection/paste/drop, not on Send. A removed draft (or an
      // unmounted conversation) must never be restored by a late callback.
      const task = (async () => {
        try {
          const attachment = await uploadImage(image.file, (loaded, total) => {
            if (!imagesRef.current.some(item => item.key === image.key)) return
            updateImages(current => current.map(item => item.key === image.key
              ? { ...item, progress: Math.min(100, Math.round(100 * loaded / Math.max(1, total))) } : item))
          })
          if (!imagesRef.current.some(item => item.key === image.key)) return
          updateImages(current => current.map(item => item.key === image.key
            ? { ...item, uploading: false, progress: 100, attachment } : item))
          return attachment
        } catch (cause) {
          if (!imagesRef.current.some(item => item.key === image.key)) return
          const message = object(cause) && typeof cause.message === "string" ? cause.message : "Không thể tải ảnh."
          updateImages(current => current.map(item => item.key === image.key
            ? { ...item, uploading: false, error: message } : item))
          if (pendingSend.current !== null) {
            pendingSend.current = null
            setSendingImages(false)
          }
          failure(message)
        }
      })()
      uploadTasks.current.set(image.key, task)
    }
  }
  useEffect(() => () => {
    for (const image of imagesRef.current) URL.revokeObjectURL(image.url)
    imagesRef.current = []
    uploadTasks.current.clear()
    pendingSend.current = null
  }, [])
  const uploadingImages = images.some(image => image.uploading)
  const failedImages = images.some(image => image.error)
  const usageItem = items.find((item) => item.kind === "context_window")
  const usageBuffer = usageItem?.kind === "context_window" ? usageItem.usageBuffer : emptyUsage
  const subscribe = useCallback((notify: () => void) => usageBuffer.subscribe(() => notify()), [usageBuffer])
  const getUsage = useCallback(() => usageBuffer.value(), [usageBuffer])
  const usage = useSyncExternalStore(subscribe, getUsage, getUsage)
  const usagePct = usage.used === null ? 0 : Math.min(100, Math.round(usage.used / usage.limit * 100))
  const pickerItem = picker === null ? null : items[picker]
  const choices = picker === null ? [] : choicesAt(items, picker, selection)
  const modelIndex = items.findIndex((item) => item.kind === "model")
  const accessIndices = items.flatMap((item, index) => item.kind !== "context_window"
    && item.kind !== "model" && item.placement === "permission" ? [index] : [])
  const accessOpen = picker !== null && accessIndices.includes(picker)
  const fileAccessIndex = accessIndices.find(index => items[index]?.kind !== "context_window"
    && items[index]?.id === "filesystem_mode") ?? accessIndices[0]
  const currentFilePermission = fileAccessIndex === undefined ? "Chưa chọn" :
    choicesAt(items, fileAccessIndex, selection)[selection[fileAccessIndex] ?? 0]?.label ?? "Chưa chọn"
  const accessTabTitle = (index: number) => {
    const item = items[index]
    if (!item || item.kind === "context_window") return "Quyền truy cập"
    if (item.id === "filesystem_mode") return "Quyền truy cập tệp"
    if (item.id === "access") return "Quyền mạng"
    if (item.id === "host_loopback") return "Quyền máy cục bộ"
    return item.label
  }
  const reasoningIndex = items.findIndex((item) => item.kind !== "context_window" && item.id === "reasoning_effort")
  const modelItem = modelIndex >= 0 ? items[modelIndex] : undefined
  const selectedModelId = modelItem?.kind === "model"
    ? modelItem.models[selection[modelIndex] ?? 0]?.model_id ?? "" : ""
  const modelLabel = modelItem?.kind === "model"
    ? modelItem.models[selection[modelIndex] ?? 0]?.name ?? "Mô hình" : "Mô hình"
  const reasoningChoices = reasoningIndex >= 0 ? choicesAt(items, reasoningIndex, selection) : []
  const reasoningLabel = reasoningChoices[selection[reasoningIndex] ?? 0]?.label
  const reasoningDisplay = reasoningLabel ? reasoningLabel.charAt(0).toUpperCase() + reasoningLabel.slice(1) : ""
  const modelDisplayLabel = reasoningLabel ? `${modelLabel} ${reasoningDisplay}` : modelLabel
  const chooseModelOption = (index: number, option: number) => {
    const next = selectOption(items, selection, index, option)
    if (next.every((value, position) => value === selection[position])) return
    setSelection(next)
    const selected = selectedItems(items, next)
    if (typeof selected.model_id === "string") onModelSelectionChange?.({
      model_id: selected.model_id,
      ...(typeof selected.reasoning_effort === "string" ? { reasoning_effort: selected.reasoning_effort } : {}),
    })
  }
  const openPicker = (index: number) => {
    setAddOpen(false)
    setPicker((current) => current === index ? null : index)
  }

  const applyPermission = (index: number, optionIndex: number) => {
    const choice = choicesAt(items, index, selection)[optionIndex]
    if (!choice || optionIndex === selection[index]) return
    setSelection(current => selectOption(items, current, index, optionIndex))
    if (items[index]?.kind !== "context_window" && items[index]?.id === "host_loopback") {
      if (typeof choice.value === "boolean") onHostLoopbackSelectionChange?.(choice.value)
    } else if (typeof choice.value === "string") onAccessSelectionChange?.(choice.value)
    // Keep the shared panel open so users can review/change all three rights.
  }

  useEffect(() => {
    if (picker === null || picker === modelIndex) return undefined
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!composerAreaRef.current?.contains(event.target)) setPicker(null)
    }
    document.addEventListener("pointerdown", closeOutside)
    return () => document.removeEventListener("pointerdown", closeOutside)
  }, [picker, modelIndex])

  useEffect(() => {
    if (!addOpen) return undefined
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!composerAreaRef.current?.contains(event.target)) setAddOpen(false)
    }
    document.addEventListener("pointerdown", closeOutside)
    return () => document.removeEventListener("pointerdown", closeOutside)
  }, [addOpen])

  const send = async () => {
    const attachedImages = imagesRef.current
    if (loading || pendingSend.current !== null || attachedImages.some(image => image.error)
      || (!text.trim() && !attachedImages.length) || !canSend) return
    pinToBottom()
    const input = {
      type: "send",
      id: "chat-input-" + crypto.randomUUID(),
      text,
      items: selectedItems(items, selection),
    } as const
    if (!attachedImages.length) {
      const token = Symbol("text-send")
      pendingSend.current = token
      setSendingText(true)
      try {
        const accepted = await inputBuffer.push(input)
        if (pendingSend.current === token && accepted !== false) setText("")
      } catch (cause) {
        onImageError?.(cause instanceof Error ? cause.message : "Không thể gửi tin nhắn.")
      } finally {
        if (pendingSend.current === token) {
          pendingSend.current = null
          setSendingText(false)
        }
      }
      return
    }
    const token = Symbol("image-send")
    pendingSend.current = token
    setSendingImages(true)
    setImageFailure("")
    try {
      // Uploads started on attach. One click freezes this draft and waits for
      // all of its existing tasks, without uploading again or sending a subset.
      const results = await Promise.all(attachedImages.map(image =>
        Promise.resolve(image.attachment ?? uploadTasks.current.get(image.key))))
      if (pendingSend.current !== token) return
      const uploaded = results.flatMap(image => image ? [image] : [])
      if (uploaded.length !== attachedImages.length) return // Upload already reported its error.
      const accepted = await inputBuffer.push({ ...input, images: uploaded })
      if (pendingSend.current !== token) return
      if (accepted === false) {
        // Host already emitted the precise image_send_rejected banner.
        setImageFailure("Ảnh chưa được gửi. Kiểm tra thông báo từ Host.")
        return
      }
      for (const image of attachedImages) {
        URL.revokeObjectURL(image.url)
        uploadTasks.current.delete(image.key)
      }
      updateImages(() => [])
      setText("")
    } catch (cause) {
      if (pendingSend.current === token)
        failure(cause instanceof Error ? cause.message : "Không thể gửi ảnh.")
    } finally {
      if (pendingSend.current === token) {
        pendingSend.current = null
        setSendingImages(false)
      }
    }
  }
  const cancel = () => {
    if (loading || pendingSend.current !== null) return
    inputBuffer.push({ type: "send", id: "cancel-" + crypto.randomUUID(), text: "/cancel", items: {} })
  }
  useEffect(() => {
    if (loading) { setPicker(null); setAddOpen(false) }
  }, [loading])
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (loading) return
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
        const currentPicker = modelOpen ? modelIndex : picker
        const position = currentPicker === null ? -1 : selectable.indexOf(currentPicker)
        const next = currentPicker === null ? (event.shiftKey ? selectable.at(-1) : selectable[0]) :
          selectable[(position + (event.shiftKey ? -1 : 1) + selectable.length) % selectable.length]
        if (next !== undefined) {
          if (next === modelIndex) setModelOpen(true)
          else setPicker(next)
        }
      }
    }
    if (event.key === "PageUp" && onPageUp?.()) event.preventDefault()
    if (event.key === "PageDown" && onPageDown?.()) event.preventDefault()
    if (event.key === "Escape") setPicker(null)
  }
  return <div className="composer-area" ref={composerAreaRef} aria-busy={loading || sendingText || sendingImages || uploadingImages || undefined}
    onPasteCapture={(event: ClipboardEvent<HTMLDivElement>) => {
      if (uploadImage) attach(Array.from(event.clipboardData.files).filter(file => file.type.startsWith("image/")))
    }} onDragOver={(event: DragEvent<HTMLDivElement>) => {
      if (uploadImage && event.dataTransfer.types.includes("Files")) event.preventDefault()
    }} onDrop={(event: DragEvent<HTMLDivElement>) => {
      if (!uploadImage) return
      event.preventDefault()
      attach(Array.from(event.dataTransfer.files).filter(file => file.type.startsWith("image/")))
    }}>
    {activeSession && <ComposerToolTray key={activeSession.sendId}
      session={activeSession} approvals={pendingWorkspaceAccess}
      onDecision={onWorkspaceAccessDecision} extensionApprovals={pendingExtensionDeploy}
      onExtensionDecision={onExtensionDeployDecision} tasks={todoTasks}
      queuedDrafts={queuedDrafts}/>}
    <div>
    {accessOpen && picker !== null && <div className="composer-popover composer-popover--access" role="dialog" aria-label="Bảng quyền truy cập">
      <div className="composer-permission__options" role="tabpanel"
        id="composer-permission-options" aria-labelledby={`composer-permission-tab-${picker}`}>
        <div className="composer-permission__choices" role="radiogroup" aria-label={accessTabTitle(picker)}>
          {choices.map((choice, optionIndex) => <button key={String(choice.value)} type="button" role="radio"
            aria-checked={optionIndex === selection[picker]}
            className={`composer-permission__choice${optionIndex === selection[picker] ? " is-selected" : ""}`}
            onClick={() => applyPermission(picker, optionIndex)}>
            <span className="composer-permission__choice-copy">
              <strong>{choice.label}</strong>{choice.description && <small>{choice.description}</small>}
            </span>
            {optionIndex === selection[picker] && <Icon name="check" size={16}/>}
          </button>)}
        </div>
      </div>
      <div className="composer-permission__tabs" role="tablist" aria-label="Nhóm quyền truy cập">
        {accessIndices.map(index => <button key={index} type="button"
          id={`composer-permission-tab-${index}`} role="tab"
          aria-selected={picker === index} aria-controls="composer-permission-options"
          className={`composer-permission__tab${picker === index ? " is-active" : ""}`}
          onClick={() => setPicker(index)}>{accessTabTitle(index)}</button>)}
      </div>
      <div className="composer-permission__summary" aria-label="Trạng thái ba quyền">
        {accessIndices.map((index, position) => {
          const current = choicesAt(items, index, selection)[selection[index] ?? 0]
          return <span className="composer-permission__summary-part" key={index}>
            {position > 0 && <span className="composer-permission__separator" aria-hidden="true">/</span>}
            <span className="composer-permission__summary-value" title={accessTabTitle(index)}>
              {current?.label ?? "Chưa chọn"}
            </span>
          </span>
        })}
      </div>
    </div>}
    {pickerItem && pickerItem.kind !== "model" && !accessOpen && <div className="composer-popover composer-popover--other" role="listbox" aria-label={pickerItem.kind === "context_window" ? "Context" : pickerItem.label}>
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
            <span className={`popover-option__leading${accessIndices.includes(index) ? " is-permission" : ""}`}>
               {accessIndices.includes(index) && <Icon name={choice.icon ?? "shield-question"} size={15}/>} 
               <span className="popover-option__copy"><strong>{choice.label}</strong>{choice.description && <small>{choice.description}</small>}</span>
             </span>
            {actualIndex === selection[index] && <Icon name="check" size={16}/>}
          </button>
        })}
      </div>
    </div>}
    {addOpen && imageActions.length > 0 &&
      <ComposerAddPanel items={imageActions} onSelect={(id) => {
        setAddOpen(false)
        if (id === "__attach_image") imagePicker.current?.click()
        else onAddPanelSelect?.(id)
      }}/>}
    <div className="composer-shell chat-composer">
      {uploadImage && <input ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp,image/gif"
        multiple hidden onChange={event => {
          attach(Array.from(event.currentTarget.files ?? []))
          event.currentTarget.value = ""
        }}/>}
      {images.length > 0 && <div className="chat-composer__images" aria-label="Ảnh đang đính kèm">
        {images.map(image => <div className="chat-composer__image" key={image.key}>
          <img src={image.url} alt={image.file.name}/>
          {image.uploading && <div className="chat-composer__image-loading">
            <span>{image.progress}%</span><div className="chat-composer__image-progress">
              <div style={{ width: image.progress + "%" }}/></div>
          </div>}
          {!sendingImages && <button type="button" aria-label={"Xóa ảnh " + image.file.name}
            onClick={() => {
              if (pendingSend.current !== null) return
              URL.revokeObjectURL(image.url)
              uploadTasks.current.delete(image.key)
              updateImages(current => current.filter(item => item.key !== image.key))
              setImageFailure(imagesRef.current.find(item => item.error)?.error ?? "")
            }}><Icon name="close" size={13}/></button>}
        </div>)}
      </div>}
      {imageFailure && <div className="chat-composer__image-error" role="alert">{imageFailure}</div>}
      <textarea className="chat-composer__input" aria-label="Message" value={text}
        disabled={loading || sendingImages || sendingText}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={keyDown} placeholder={placeholder ?? "Nhắn cho Homegrowh…"} rows={1}/>
      <div className="composer-bottom chat-composer__footer">
        {imageActions.length > 0 && <button type="button"
          className="chat-composer__add" aria-label="Add to conversation"
          aria-haspopup="menu" aria-expanded={addOpen} title="Add" disabled={loading || sendingImages || sendingText}
          onClick={() => setAddOpen((value) => !value)}>
          <Icon name="plus" size={18}/>
        </button>}
        {fileAccessIndex !== undefined && <button type="button"
          className="chat-composer__sandbox"
          aria-label={`Quyền tệp: ${currentFilePermission}. ${accessOpen ? "Đóng" : "Mở"} bảng quyền`}
          aria-haspopup="dialog" aria-expanded={accessOpen}
          title={`Quyền tệp: ${currentFilePermission}`} disabled={loading}
          onClick={() => { setAddOpen(false); setPicker(current => accessIndices.includes(current ?? -1) ? null : fileAccessIndex) }}>
          <span className="chat-composer__sandbox-label">{currentFilePermission}</span>
          <Icon name="down" size={13} className="chat-composer__sandbox-chevron"/>
        </button>}
        <div className="chat-composer__model-cluster">
          {modelItem?.kind === "model" && <ModelMenu
            models={modelItem.models}
            isOpen={modelOpen}
            loading={modelCatalogLoading} deferContent
            selectedModelId={selectedModelId}
            triggerRef={modelButtonRef}
            dismissBoundaryRef={composerAreaRef}
            onSelect={(model) => {
              const index = modelIndex
              const selectedModelIndex = choicesAt(items, modelIndex, selection)
                .findIndex((option) => option.value === model.model_id)
              chooseModelOption(index, selectedModelIndex)
            }}
            onClose={() => setModelOpen(false)}
            reasoning={reasoningChoices.length > 0 ? {
              options: reasoningChoices,
              selectedIndex: selection[reasoningIndex] ?? 0,
              onChange: (index) => chooseModelOption(reasoningIndex, index),
            } : undefined}
          />}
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
          <button type="button" ref={modelButtonRef} className="chat-composer__model"
            aria-label={`Chọn mô hình, hiện tại ${modelDisplayLabel}`} aria-haspopup="dialog"
            aria-expanded={modelOpen} title={modelDisplayLabel} disabled={loading}
            onClick={() => setModelOpen(open => !open)}>
            <span className="chat-composer__model-label">{modelLabel}</span>
            {reasoningLabel && <span className="chat-composer__reasoning-label">{reasoningDisplay}</span>}
            <Icon name="down" size={13} className="chat-composer__model-chevron"/>
          </button>
        </div>
        {canCancel && !text.trim() && images.length === 0 && !sendingImages && !sendingText
          ? <button className="chat-composer__cancel" type="button"
              onClick={cancel} disabled={loading}
              aria-label="Dừng phiên hiện tại" title="Dừng phiên hiện tại"><Icon name="stop" size={15}/></button>
          : <button className="send-button chat-composer__send" type="button"
              onClick={send}
              disabled={loading || sendingText || sendingImages || failedImages || (!text.trim() && !images.length) || !canSend}
              aria-label="Send message">
              {sendingImages || sendingText ? <span className="chat-composer__send-spinner" aria-label="Đang xử lý tin nhắn"/>
                : <Icon name="arrow" size={17}/>}
            </button>}
      </div>
    </div>
    </div>
  </div>
})
