import { displayErrorMessage } from "../presentation_contract.js";
import type { ResolveFileIcon } from "../presentation_contract.contract.js";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent, type ClipboardEvent, type KeyboardEvent } from "react"
import { flushSync } from "react-dom"
import type { ChatComposerProps, ChatComposerAddItem, ChatComposerItem } from "./types.contract.js";
import type { ChatComposerModelSelection, ChatComposerMcp, ChatContextUsage, ChatInputBuffer, ChatQueuedDrafts, WorkspaceAccessApprovalView, ExtensionDeployApprovalView, TerminalUnsandboxedApprovalView, FolderExplorerEntry } from "./types.contract.js";
import type { ImageAttachment } from "../presentation_contract.contract.js";
import type { ComposerSelectionPort } from './selection_port.js'
import { ComposerAddPanel } from "./composer_add_panel.js"
import { applyPromptEdit, deletePromptReference, inputPrompt, insertPromptReference, promptSelection, promptText, recoverPrompt } from "./composer_prompt.js";
import type { ComposerPrompt } from "./composer_prompt.contract.js";
import { toggleReadOnlyFolder } from "./readonly_folder_selection.js"
import { ReadonlyFolderPicker } from "./readonly_folder_explorer.js"
import { ModelMenu } from "../menu_model/menu.js"
import { ComposerToolTray, type ComposerTrayPresenters } from "./composer_tool_tray.js"
import { WorkspaceAccessPrompt } from "./workspace_access_inline.js"
import { ExtensionDeployPrompt } from "./extension_deploy_prompt.js"
import { TerminalUnsandboxedPrompt } from "./terminal_unsandboxed_prompt.js"
import { TodoWritePopup } from "../tools/todo_write/todo_popup.js"
import { ComposerDraftQueue } from "./composer_draft_queue.js"
import type { TodoTask } from "../tool_renderer.types.js"
import type { ActiveConversationSession } from "../navigation/activity.public.js"
import { Icon } from "../icons.shared_leaf.js"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import type { RecoverableSend } from "./types.contract.js";
// oxlint-disable-next-line import/no-unassigned-import -- composer stylesheet is bundled for its side effect
import "./composer.css"

const emptyUsageValue: ChatContextUsage = { used: null, limit: 1 }
const emptyUsage = {
  value: (): ChatContextUsage => emptyUsageValue,
  subscribe: (_listener: (value: ChatContextUsage) => void) => () => {},
}

const trayPresenters: ComposerTrayPresenters = {
  WorkspaceAccessPrompt, ExtensionDeployPrompt, TerminalUnsandboxedPrompt, TodoWritePopup,
  ComposerDraftQueue,
}

export type { ChatComposerProps } from "./types.contract.js";


/** Owns menu selection, input state and the send contract, just like TUI. */
export const ChatComposer = memo(function ChatComposer({ selectionCore, composerItems, inputBuffer, queuedDrafts, restoredModelSelection, unavailableModelId, onModelSelectionChange, onComposerSelectionSnapshot, onAccessSelectionChange, onPermissionSelectionChange, onHostLoopbackSelectionChange, readOnlyFolders = [], listDirectory, resolveFileIcon, readonlyDirectoryChange, initialExplorerRoot = "", onReadOnlyFoldersChange,
  pendingWorkspaceAccess = [], onWorkspaceAccessDecision, pendingExtensionDeploy = [], onExtensionDeployDecision, pendingTerminalUnsandboxed = [], onTerminalUnsandboxedDecision, todoTasks, activeSession, canSend = true, canCancel = false, loading = false, modelCatalogLoading, addPanelItems = [], onAddPanelSelect,
  connectedMcpServers, onAddPanelOpen, onPause, onResume,
  uploadImage, onImageError, recoveredSend, imageUrl, placeholder, onPageUp, onPageDown }: ChatComposerProps) {
  const { choicesAt, initialSelection, selectedItems, selectOption, validateComposerItems, restoreModelSelection } = selectionCore
  const { t } = useLocale()
  // The selector is available before the caller provides its model catalog.
  const items: readonly ChatComposerItem[] = composerItems.some((item) => item.kind === "model")
    ? composerItems : [{ kind: "model", id: "model_id", label: "Model", models: [] }, ...composerItems]
  validateComposerItems(items)
  if (items.filter(item => item.kind !== 'context_window' && item.kind !== 'model' && item.placement === 'permission').length > 3) throw {
    source:'chat_ui_react',operation:'validate_composer_layout',type:'validation_error',message:'Only three permission composer items are supported',data:[],causes:[],
  }
  if (addPanelItems.length && !onAddPanelSelect) throw Error("Add panel items require onAddPanelSelect")
  const ids = addPanelItems.map((item) => item.id)
  if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length)
    throw Error("Add panel item IDs must be distinct and non-empty")
  const [selection, setSelection] = useState(() => initialSelection(items))
  const notifyComposerSnapshot = useRef(onComposerSelectionSnapshot)
  notifyComposerSnapshot.current = onComposerSelectionSnapshot
  // A file read can arrive after this composer mounts, including in an active
  // Session. Its explicit snapshot overrides model RAM, never the typed draft.
  const userSelected = useRef(new Set<string>())
  const appliedModelRestore = useRef<ChatComposerModelSelection | undefined>(undefined)
  // Extension registration can add/remove model options while the Composer
  // stays mounted. Preserve selection by stable value, NEVER by stale index.
  const previousItems = useRef<readonly ChatComposerItem[]>(items)
  const catalogIdentity = items.map(item => item.kind === "model"
    ? `model:${item.selectedIndex ?? 0}:${item.models.map(model => model.model_id).join("\u0000")}`
    : item.kind === "context_window" ? "context"
      : `${item.id}:${item.selectedIndex ?? 0}:${item.dependsOn ? JSON.stringify(item.dependsOn)
        : item.options.map(option => String(option.value)).join("\u0000")}`).join("|")
  useLayoutEffect(() => {
    const before = previousItems.current
    previousItems.current = items
    const restored = restoredModelSelection && appliedModelRestore.current !== restoredModelSelection
      ? restoreModelSelection(items, restoredModelSelection) : null
    if (restored) {
      appliedModelRestore.current = restoredModelSelection
      userSelected.current.add("model_id")
      userSelected.current.add("reasoning_effort")
    }
    setSelection(current => {
      const next = initialSelection(items)
      for (const [index, item] of items.entries()) {
        if (item.kind === "context_window") continue
        if (restored && (item.id === "model_id" || item.id === "reasoning_effort")) {
          next[index] = restored[index] ?? 0
          continue
        }
        const oldIndex = before.findIndex(previous => previous.kind !== "context_window"
          && previous.id === item.id)
        if (oldIndex < 0) continue
        const previousItem = before[oldIndex]
        if (!previousItem || previousItem.kind === "context_window") continue
        if (!userSelected.current.has(item.id)
          && previousItem.selectedIndex !== item.selectedIndex) continue
        const priorValue = choicesAt(before, oldIndex, current)[current[oldIndex] ?? 0]?.value
        const nextIndex = choicesAt(items, index, next).findIndex(choice => choice.value === priorValue)
        if (nextIndex >= 0) next[index] = nextIndex
      }
      return current.length === next.length && current.every((value, index) => value === next[index])
        ? current : next
    })
  }, [catalogIdentity, restoredModelSelection])
  useEffect(() => {
    if (loading || !notifyComposerSnapshot.current) return
    const selected = selectedItems(items, selection)
    if (typeof selected.model_id !== "string" || !selected.model_id) return
    notifyComposerSnapshot.current({ model_id: selected.model_id,
      ...(typeof selected.reasoning_effort === "string"
        ? { reasoning_effort: selected.reasoning_effort } : {}) })
  }, [selection, catalogIdentity, loading])
  const [picker, setPicker] = useState<number | null>(null)
  const [folderError, setFolderError] = useState("")
  const selectedFolders = useRef<readonly string[]>(readOnlyFolders)
  useEffect(() => { selectedFolders.current = readOnlyFolders }, [readOnlyFolders])
  const readOnlyTab = -1
  // Model/reasoning selection is an independent, persistent composer panel.
  // Permission and + controls must not dismiss it.
  const [modelOpen, setModelOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const composerAreaRef = useRef<HTMLDivElement>(null)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const [prompt, setPrompt] = useState<ComposerPrompt>({ text: "", references: [] })
  const text = prompt.text
  const mcpMentions = [...new Map(prompt.references.map(reference =>
    [reference.server.serverId, reference.server])).values()]
  const promptInput = useRef<HTMLTextAreaElement>(null)
  const promptHighlight = useRef<HTMLDivElement>(null)
  const syncPromptScroll = () => {
    if (!promptInput.current || !promptHighlight.current) return
    promptHighlight.current.scrollTop = promptInput.current.scrollTop
    promptHighlight.current.scrollLeft = promptInput.current.scrollLeft
  }
  const promptCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (promptCaret.current !== null && promptInput.current) {
      promptInput.current.focus()
      promptInput.current.setSelectionRange(promptCaret.current, promptCaret.current)
      promptCaret.current = null
    }
    syncPromptScroll()
  }, [prompt])
  useEffect(() => {
    const input = promptInput.current
    if (!input) return undefined
    // Virtual keyboards do not necessarily emit keydown. Use their native
    // beforeinput deletion range as well, without interfering with IME commits.
    const beforeInput = (event: InputEvent) => {
      if (loading || event.isComposing || !event.cancelable) return
      const direction = event.inputType === "deleteContentBackward" ? "backward"
        : event.inputType === "deleteContentForward" ? "forward" : null
      const start = input.selectionStart, end = input.selectionEnd
      const touchesTag = prompt.references.some(reference => start <= reference.end + 1 && end >= reference.start - 1)
      const inserted = event.inputType === "insertText" ? event.data
        : event.inputType === "insertLineBreak" ? "\n" : null
      const next = direction ? deletePromptReference(prompt, start, end, direction)
        : touchesTag && inserted !== null ? applyPromptEdit(prompt, start, end, inserted) : null
      if (!next) return
      event.preventDefault()
      promptCaret.current = next.caret
      setPrompt(next.prompt)
    }
    input.addEventListener("beforeinput", beforeInput)
    return () => input.removeEventListener("beforeinput", beforeInput)
  }, [prompt, loading])
  const hasAddPanel = !!uploadImage || addPanelItems.length > 0
    || connectedMcpServers !== undefined || !!onAddPanelOpen
  type DraftImage = { key: string; file?: File; name: string; url: string; progress: number;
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
    ? [{ id: "__attach_image", label: t("composer.attachImage"), description: t("composer.uploadComputer"), icon: "image" }, ...addPanelItems]
    : addPanelItems
  const failure = (cause: unknown, operation: "composer_image" | "image_upload" | "send" = "composer_image") => {
    const message = displayErrorMessage(cause)
    setImageFailure(message)
    onImageError?.(message, cause, operation)
  }
  const attach = (incoming: readonly File[]) => {
    if (pendingSend.current !== null || !uploadImage || !incoming.length) return
    if (imagesRef.current.length + incoming.length > 10) {
      failure("Mỗi lần chỉ được gửi tối đa 10 ảnh.")
      return
    }
    const drafts: DraftImage[] = incoming.map(file => ({ key: crypto.randomUUID(), file, name: file.name,
      url: URL.createObjectURL(file), progress: 0, uploading: true }))
    updateImages(previous => [...previous, ...drafts])
    setImageFailure(imagesRef.current.find(image => image.error)?.error ?? "")
    for (const image of drafts) {
      // Start on selection/paste/drop, not on Send. A removed draft (or an
      // unmounted conversation) must never be restored by a late callback.
      const task = (async () => {
        try {
          const attachment = await uploadImage(image.file!, (loaded, total) => {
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
          const message = displayErrorMessage(cause)
          updateImages(current => current.map(item => item.key === image.key
            ? { ...item, uploading: false, error: message } : item))
          if (pendingSend.current !== null) {
            pendingSend.current = null
            setSendingImages(false)
          }
          failure(cause, "image_upload")
        }
      })()
      uploadTasks.current.set(image.key, task)
    }
  }
  useEffect(() => () => {
    for (const image of imagesRef.current) if (image.file) URL.revokeObjectURL(image.url)
    imagesRef.current = []
    uploadTasks.current.clear()
    pendingSend.current = null
  }, [])
  const recoveredIdentities = useRef(new Map<string, string>())
  useEffect(() => {
    if (!recoveredSend) return
    const draft = recoveredSend.input
    const identity = JSON.stringify([draft.conversationId, draft.id])
    const payload = JSON.stringify(draft)
    const previous = recoveredIdentities.current.get(identity)
    if (previous !== undefined) {
      if (previous !== payload) failure("Conflicting recovery payload for the same Send", "send")
      return
    }
    recoveredIdentities.current.set(identity, payload)
    setPrompt(current => recoverPrompt(current, draft.text, draft.mcpMentions ?? []))
    updateImages(current => [...current, ...(draft.images ?? [])
      .filter(attachment => !current.some(image => image.attachment?.id === attachment.id))
      .map(attachment => ({
        key: "restored-" + attachment.id, name: "Ảnh đã tải", url: imageUrl?.(attachment.id) ?? "",
        progress: 100, uploading: false, attachment,
      }))])
  }, [recoveredSend])
  const uploadingImages = images.some(image => image.uploading)
  const failedImages = images.some(image => image.error)
  const usageItem = items.find((item) => item.kind === "context_window")
  const usageBuffer = usageItem?.kind === "context_window" ? usageItem.usageBuffer : emptyUsage
  const subscribe = useCallback((notify: () => void) => usageBuffer.subscribe(() => notify()), [usageBuffer])
  const getUsage = useCallback(() => usageBuffer.value(), [usageBuffer])
  const usage = useSyncExternalStore(subscribe, getUsage, getUsage)
  const usagePct = usage.used === null ? 0 : Math.min(100, Math.round(usage.used / usage.limit * 100))
  const pickerItem = picker === null ? null : items[picker]
  const choices = picker === null || picker === readOnlyTab ? [] : choicesAt(items, picker, selection)
  const modelIndex = items.findIndex((item) => item.kind === "model")
  const accessIndices = items.flatMap((item, index) => item.kind !== "context_window"
    && item.kind !== "model" && item.placement === "permission" ? [index] : [])
  const accessOpen = picker === readOnlyTab || picker !== null && accessIndices.includes(picker)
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
  const modelLabel = unavailableModelId !== undefined ? `${unavailableModelId || "Model"} (unavailable)` : modelItem?.kind === "model"
    ? modelItem.models[selection[modelIndex] ?? 0]?.name ?? "Mô hình" : "Mô hình"
  const reasoningChoices = reasoningIndex >= 0 ? choicesAt(items, reasoningIndex, selection) : []
  const reasoningLabel = unavailableModelId !== undefined
    ? restoredModelSelection?.reasoning_effort : reasoningChoices[selection[reasoningIndex] ?? 0]?.label
  const reasoningDisplay = reasoningLabel ? reasoningLabel.charAt(0).toUpperCase() + reasoningLabel.slice(1) : ""
  const modelDisplayLabel = reasoningLabel ? `${modelLabel} ${reasoningDisplay}` : modelLabel
  const chooseModelOption = (index: number, option: number) => {
    const next = selectOption(items, selection, index, option)
    if (unavailableModelId === undefined && next.every((value, position) => value === selection[position])) return
    const changedItem = items[index]
    if (changedItem?.kind !== "context_window") userSelected.current.add(changedItem.id)
    setSelection(next)
    const selected = selectedItems(items, next)
    if (typeof selected.model_id === "string") onModelSelectionChange?.({
      model_id: selected.model_id,
      ...(typeof selected.reasoning_effort === "string" ? { reasoning_effort: selected.reasoning_effort } : {}),
    })
  }
  const applyPermission = (index: number, optionIndex: number) => {
    const choice = choicesAt(items, index, selection)[optionIndex]
    if (!choice || optionIndex === selection[index]) return
    const changedItem = items[index]
    if (changedItem?.kind !== "context_window") userSelected.current.add(changedItem.id)
    setSelection(current => selectOption(items, current, index, optionIndex))
    const field = items[index]?.kind !== "context_window" ? items[index]?.id : undefined
    if (onPermissionSelectionChange && (field === "access" || field === "filesystem_mode"
      || field === "host_loopback") && (typeof choice.value === "string" || typeof choice.value === "boolean")) {
      onPermissionSelectionChange(field, choice.value)
    } else if (field === "host_loopback") {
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

  const changeReadOnlyFolders = (path: string) => {
    if (!onReadOnlyFoldersChange) return
    const paths = toggleReadOnlyFolder(selectedFolders.current, path)
    selectedFolders.current = paths
    setFolderError("")
    void Promise.resolve().then(() => onReadOnlyFoldersChange(paths)).catch(cause => {
      setFolderError(displayErrorMessage(cause))
    })
  }
  const send = async () => {
    const attachedImages = imagesRef.current
    if (loading || pendingSend.current !== null || attachedImages.some(image => image.error)
      || (!text.trim() && !attachedImages.length && !mcpMentions.length) || !canSend) return
    const selected = selectedItems(items, selection)
    const input = {
      type: "send",
      id: "chat-input-" + crypto.randomUUID(),
      text: promptText(prompt),
      ...(mcpMentions.length ? { mcpMentions: [...mcpMentions] } : {}),
      // Intervention belongs to the existing native Session; it must not
      // inherit a new Send's model selection. Permission state is saved by
      // Chat Workspace separately, before the new Send is dispatched.
      items: canCancel ? {} : {
        model_id: selected.model_id,
        ...(typeof selected.reasoning_effort === "string"
          ? { reasoning_effort: selected.reasoning_effort } : {}),
      },
    } as const
    if (!attachedImages.length) {
      const token = Symbol("text-send")
      pendingSend.current = token
      // Commit the EXISTING spinner before invoking the asynchronous owner.
      // Otherwise a fast acknowledgement can batch true/false into one frame.
      flushSync(() => setSendingText(true))
      let prepared = false
      const clearSubmitted = () => {
        if (prepared || pendingSend.current !== token) return
        prepared = true
        setPrompt(current => current === prompt ? { text: "", references: [] } : current)
      }
      try {
        const accepted = await inputBuffer.push(input, clearSubmitted)
        // Legacy embedders and intervention queues still clear on successful
        // receipt, but never erase a different draft typed during the wait.
        if (accepted !== false) clearSubmitted()
      } catch (cause) {
        onImageError?.(displayErrorMessage(cause), cause, "send")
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
    flushSync(() => setSendingImages(true))
    setImageFailure("")
    let prepared = false
    const clearSubmitted = () => {
      if (prepared || pendingSend.current !== token) return
      prepared = true
      const submitted = new Set(attachedImages.map(image => image.key))
      for (const image of attachedImages) {
        if (image.file) URL.revokeObjectURL(image.url)
        uploadTasks.current.delete(image.key)
      }
      updateImages(current => current.filter(image => !submitted.has(image.key)))
      setPrompt(current => current === prompt ? { text: "", references: [] } : current)
    }
    try {
      // Uploads started on attach. One click freezes this draft and waits for
      // all of its existing tasks, without uploading again or sending a subset.
      const results = await Promise.all(attachedImages.map(image =>
        Promise.resolve(image.attachment ?? uploadTasks.current.get(image.key))))
      if (pendingSend.current !== token) return
      const uploaded = results.flatMap(image => image ? [image] : [])
      if (uploaded.length !== attachedImages.length) return // Upload already reported its error.
      const accepted = await inputBuffer.push({ ...input, images: uploaded }, clearSubmitted)
      if (pendingSend.current !== token) return
      if (accepted === false) {
        // Host already emitted the precise image_send_rejected banner.
        setImageFailure("Ảnh chưa được gửi. Kiểm tra thông báo từ Host.")
        return
      }
      clearSubmitted()
    } catch (cause) {
      if (pendingSend.current === token)
        failure(cause)
    } finally {
      if (pendingSend.current === token) {
        pendingSend.current = null
        setSendingImages(false)
      }
    }
  }
  const [pendingControl, setPendingControl] = useState<"pausing" | "resuming" | null>(null)
  const controlInFlight = useRef(false)
  useLayoutEffect(() => { controlInFlight.current = false; setPendingControl(null) },
    [activeSession?.sendId, activeSession?.pauseState, canCancel])
  const [stopping, setStopping] = useState(false)
  const cancelIntent = useRef<symbol | null>(null)
  // An accepted Cancel only starts shutdown. Keep Stop locked until this
  // Session leaves activity, even if its Cancel row has already completed.
  useLayoutEffect(() => { cancelIntent.current = null; setStopping(false) },
    [activeSession?.sendId, canCancel])
  const pausePhase = canCancel ? pendingControl ?? activeSession?.pauseState : undefined
  const controlPending = pausePhase === "pausing" || pausePhase === "resuming"
  const requestPause = async (resume: boolean) => {
    if (loading || !canCancel || stopping || cancelIntent.current || controlInFlight.current
      || controlPending || (resume ? pausePhase !== "paused" : pausePhase !== undefined)) return
    const operation = resume ? onResume : onPause
    if (!operation) return
    controlInFlight.current = true
    setPendingControl(resume ? "resuming" : "pausing")
    try { await operation() } // HTTP ACK is NOT proof of pause; keep the spinner.
    catch (cause) { controlInFlight.current = false; setPendingControl(null); failure(cause) }
  }
  const cancel = () => {
    if (loading || !canCancel || pausePhase || controlInFlight.current || cancelIntent.current) return
    const intent = Symbol("cancel")
    cancelIntent.current = intent
    setStopping(true)
    void (async () => {
      try {
        const accepted = await inputBuffer.push({ type: "send", id: "cancel-" + crypto.randomUUID(),
          text: "/cancel", items: {} })
        if (accepted === false && cancelIntent.current === intent) {
          cancelIntent.current = null
          setStopping(false)
          failure("Không thể gửi yêu cầu dừng phiên.", "send")
        }
      } catch (cause) {
        if (cancelIntent.current !== intent) return // A newer Session owns the button.
        cancelIntent.current = null
        setStopping(false)
        failure(cause, "send")
      }
    })()
  }
  useEffect(() => {
    if (loading) { setPicker(null); setAddOpen(false) }
  }, [loading])
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (loading || event.nativeEvent.isComposing) return
    const input = event.currentTarget
    if (event.key === "Backspace" || event.key === "Delete") {
      const next = deletePromptReference(prompt, input.selectionStart, input.selectionEnd,
        event.key === "Backspace" ? "backward" : "forward")
      if (next) {
        event.preventDefault()
        promptCaret.current = next.caret
        setPrompt(next.prompt)
        return
      }
    }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight")
      && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
      && input.selectionStart === input.selectionEnd) {
      const caret = input.selectionStart
      const reference = prompt.references.find(item => event.key === "ArrowLeft"
        ? caret > item.start - 1 && caret <= item.end + 1
        : caret >= item.start - 1 && caret < item.end + 1)
      if (reference) {
        event.preventDefault()
        const position = event.key === "ArrowLeft" ? reference.start - 1 : reference.end + 1
        input.setSelectionRange(position, position)
        return
      }
    }
    if (event.key === "Enter" && event.ctrlKey) {
      event.preventDefault()
      const textarea = event.currentTarget
      const start = textarea.selectionStart
      const end = textarea.selectionEnd
      const next = applyPromptEdit(prompt, start, end, "\n")
      promptCaret.current = next.caret
      setPrompt(next.prompt)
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
    <ComposerToolTray key={activeSession?.sendId ?? "idle"} presenters={trayPresenters}
      approvals={pendingWorkspaceAccess ?? []}
      onDecision={onWorkspaceAccessDecision} extensionApprovals={pendingExtensionDeploy}
      onExtensionDecision={onExtensionDeployDecision} terminalApprovals={pendingTerminalUnsandboxed}
      onTerminalDecision={onTerminalUnsandboxedDecision} tasks={todoTasks}
      queuedDrafts={queuedDrafts}/>
    <div className="chat-composer-main">
    {accessOpen && picker !== null && <div className={"composer-popover composer-popover--access" + (picker === readOnlyTab ? " is-readonly" : "")} role="dialog" aria-label={t("composer.permissionPanel")}>
      <div className="composer-permission__options" role="tabpanel"
        id="composer-permission-options" aria-labelledby={picker === readOnlyTab ? "composer-permission-tab-readonly" : `composer-permission-tab-${picker}`}>
        {picker === readOnlyTab ? listDirectory
          ? <ReadonlyFolderPicker initialRoot={initialExplorerRoot} selected={readOnlyFolders}
                listDirectory={listDirectory} resolveFileIcon={resolveFileIcon}
                onToggle={changeReadOnlyFolders} watchChange={readonlyDirectoryChange}
                error={folderError} disabled={!onReadOnlyFoldersChange}/>
          : <p className="composer-readonly-folders__empty">Explorer chỉ hỗ trợ trong ứng dụng Desktop.</p> : <div className="composer-permission__choices" role="radiogroup" aria-label={accessTabTitle(picker)}>
          {choices.map((choice, optionIndex) => <button key={String(choice.value)} type="button" role="radio"
            aria-checked={optionIndex === selection[picker]}
            className={`composer-permission__choice${optionIndex === selection[picker] ? " is-selected" : ""}`}
            onClick={() => applyPermission(picker, optionIndex)}>
            <span className="composer-permission__choice-copy">
              <strong>{choice.label}</strong>{choice.description && <small>{choice.description}</small>}
            </span>
            {optionIndex === selection[picker] && <Icon name="check" size={16}/>}
          </button>)}
        </div>}
      </div>
      <div className="composer-permission__tabs" role="tablist" aria-label={t("composer.permissionGroups")}>
        {accessIndices.map(index => <button key={index} type="button"
          id={`composer-permission-tab-${index}`} role="tab"
          aria-selected={picker === index} aria-controls="composer-permission-options"
          className={`composer-permission__tab${picker === index ? " is-active" : ""}`}
          onClick={() => setPicker(index)}>{accessTabTitle(index)}</button>)}
        <button type="button" id="composer-permission-tab-readonly" role="tab"
          aria-selected={picker === readOnlyTab} aria-controls="composer-permission-options"
          className={`composer-permission__tab${picker === readOnlyTab ? " is-active" : ""}`}
          onClick={() => setPicker(readOnlyTab)}>Tuỳ chọn chỉ đọc</button>
      </div>
      <div className="composer-permission__summary" aria-label={t("composer.permissionStatus")}>
        {accessIndices.map((index, position) => {
          const current = choicesAt(items, index, selection)[selection[index] ?? 0]
          return <span className="composer-permission__summary-part" key={index}>
            {position > 0 && <span className="composer-permission__separator" aria-hidden="true">/</span>}
            <span className="composer-permission__summary-value" title={accessTabTitle(index)}>
              {current?.label ?? t("composer.unselected")}
            </span>
          </span>
        })}
        <span className="composer-permission__summary-part">
          <span className="composer-permission__separator" aria-hidden="true">/</span>
          <span className="composer-permission__summary-value" title="Tuỳ chọn chỉ đọc">
            {readOnlyFolders.length} thư mục chỉ đọc
          </span>
        </span>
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
              const changedItem = items[index]
              if (changedItem?.kind !== "context_window") userSelected.current.add(changedItem.id)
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
    {addOpen && hasAddPanel &&
      <ComposerAddPanel items={imageActions}
        mcpServers={connectedMcpServers} mcpLoaded={connectedMcpServers !== undefined}
        mcpLabel={t("composer.connectedMcp")} noMcpLabel={t("composer.noConnectedMcp")}
        onMcpSelect={connectedMcpServers !== undefined || onAddPanelOpen ? server => {
          if (pendingSend.current !== null) return
          const input = promptInput.current
          const start = input?.selectionStart ?? text.length
          const end = input?.selectionEnd ?? start
          const next = insertPromptReference(prompt, server, start, end)
          setPrompt(next)
          setAddOpen(false)
          const added = next.references.find(reference => reference.server === server
            && !prompt.references.includes(reference))
          promptCaret.current = added ? added.end + 1 : start
        } : undefined}
        onSelect={(id) => {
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
      {images.length > 0 && <div className="chat-composer__images" aria-label={t("composer.attachedImages")}>
        {images.map(image => <div className="chat-composer__image" key={image.key}>
          <img src={image.url} alt={image.name}/>
          {image.uploading && <div className="chat-composer__image-loading">
            <span>{image.progress}%</span><div className="chat-composer__image-progress">
              <div style={{ width: image.progress + "%" }}/></div>
          </div>}
          {!sendingImages && <button type="button" aria-label={t("composer.removeImage", { name: image.name })}
            onClick={() => {
              if (pendingSend.current !== null) return
              if (image.file) URL.revokeObjectURL(image.url)
              uploadTasks.current.delete(image.key)
              updateImages(current => current.filter(item => item.key !== image.key))
              setImageFailure(imagesRef.current.find(item => item.error)?.error ?? "")
            }}><Icon name="close" size={13}/></button>}
        </div>)}
      </div>}
      {imageFailure && <div className="chat-composer__image-error" role="alert">{imageFailure}</div>}
      <div className="chat-composer__prompt" data-has-references={prompt.references.length > 0}>
        {/* Native textarea owns caret/selection/IME. The inert mirror displays
            atomic MCP labels inline, without a background or attachment row. */}
        {prompt.references.length > 0 && <div ref={promptHighlight}
          className="chat-composer__input chat-composer__prompt-highlight" aria-hidden="true">
          {prompt.references.map((reference, index) => <span key={`${reference.start}:${index}`}>
            {text.slice(index === 0 ? 0 : prompt.references[index - 1]!.end, reference.start)}
            <span className="chat-composer__mcp-reference" data-mcp-server-id={reference.server.serverId}>
              {text.slice(reference.start, reference.end)}
            </span>
          </span>)}
          {text.slice(prompt.references.at(-1)?.end ?? 0)}{text.endsWith("\n") ? "\u200b" : ""}
        </div>}
        <textarea ref={promptInput} className="chat-composer__input" aria-label={t("composer.message")} value={text}
          disabled={loading}
          onChange={event => {
            const value = event.target.value
            const next = inputPrompt(prompt, value, event.target.selectionStart)
            if (next.prompt.text !== value) promptCaret.current = next.caret
            setPrompt(next.prompt)
          }}
          onPaste={event => {
            const input = event.currentTarget
            const start = input.selectionStart, end = input.selectionEnd
            if (!prompt.references.some(reference => start < reference.end && end > reference.start)) return
            if (!event.clipboardData.types.includes("text/plain")) return
            event.preventDefault()
            const next = applyPromptEdit(prompt, start, end, event.clipboardData.getData("text/plain"))
            promptCaret.current = next.caret
            setPrompt(next.prompt)
          }}
          onCopy={event => {
            const input = event.currentTarget
            const start = input.selectionStart, end = input.selectionEnd
            if (start === end || !prompt.references.some(reference => start < reference.end + 1 && end > reference.start - 1)) return
            const range = promptSelection(prompt, start, end)
            event.clipboardData.setData("text/plain", promptText(prompt, range.start, range.end))
            event.preventDefault()
          }}
          onCut={event => {
            const input = event.currentTarget
            const start = input.selectionStart, end = input.selectionEnd
            if (start === end || !prompt.references.some(reference => start < reference.end + 1 && end > reference.start - 1)) return
            const range = promptSelection(prompt, start, end)
            event.clipboardData.setData("text/plain", promptText(prompt, range.start, range.end))
            event.preventDefault()
            const next = applyPromptEdit(prompt, start, end, "")
            promptCaret.current = next.caret
            setPrompt(next.prompt)
          }}
          onSelect={event => {
            const input = event.currentTarget
            const range = promptSelection(prompt, input.selectionStart, input.selectionEnd)
            if (range.start !== input.selectionStart || range.end !== input.selectionEnd)
              input.setSelectionRange(range.start, range.end, input.selectionDirection)
          }}
          onScroll={syncPromptScroll}
          onKeyDown={keyDown} placeholder={placeholder ?? t("composer.placeholder")} rows={2}/>
      </div>
      <div className="composer-bottom chat-composer__footer">
        {hasAddPanel && <button type="button"
          className="chat-composer__add" aria-label={t("composer.add")}
          aria-haspopup="menu" aria-expanded={addOpen} title={t("composer.addTitle")} disabled={loading || sendingImages || sendingText}
          onClick={() => {
            if (!addOpen) onAddPanelOpen?.()
            setAddOpen(value => !value)
          }}>
          <Icon name="plus" size={18}/>
        </button>}
        {fileAccessIndex !== undefined && <button type="button"
          className="chat-composer__sandbox"
          aria-label={t("composer.permissionToggle", { name: currentFilePermission, action: accessOpen ? t("composer.close") : t("composer.open") })}
          aria-haspopup="dialog" aria-expanded={accessOpen}
          title={t("composer.filePermission", { name: currentFilePermission })} disabled={loading}
          onClick={() => { setAddOpen(false); setPicker(current => (current === readOnlyTab || accessIndices.includes(current ?? readOnlyTab)) ? null : fileAccessIndex) }}>
          <span className="chat-composer__sandbox-label">{currentFilePermission}</span>
          <Icon name="down" size={13} className="chat-composer__sandbox-chevron"/>
        </button>}
        <div className="chat-composer__model-cluster">
          {modelItem?.kind === "model" && <ModelMenu searchModels={selectionCore.searchModels}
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
            aria-label={t("composer.chooseModel", { model: modelDisplayLabel })} aria-haspopup="dialog"
            aria-expanded={modelOpen} title={modelDisplayLabel} disabled={loading}
            onClick={() => setModelOpen(open => !open)}>
            <span className="chat-composer__model-label">{modelLabel}</span>
            {reasoningLabel && <span className="chat-composer__reasoning-label">{reasoningDisplay}</span>}
            <Icon name="down" size={13} className="chat-composer__model-chevron"/>
          </button>
        </div>
        {canCancel
          ? <div className="chat-composer__session-controls" role="group" aria-label={t("composer.sessionControls")}>
              <button className="chat-composer__pause" type="button"
                data-pause-state={pausePhase ?? "running"} aria-busy={controlPending}
                disabled={loading || stopping || controlPending
                  || (pausePhase === "paused" ? !onResume : !onPause)}
                onClick={() => { if (!controlPending && !stopping) void requestPause(pausePhase === "paused") }}
                aria-label={t(controlPending ? "composer.processing"
                  : pausePhase === "paused" ? "composer.resume" : "composer.pause")}
                title={t(controlPending ? "composer.processing"
                  : pausePhase === "paused" ? "composer.resume" : "composer.pause")}>
                {controlPending ? <span className="chat-composer__send-spinner" aria-hidden="true"/>
                  : pausePhase === "paused"
                    ? <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/></svg>
                    : <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor"/>
                        <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor"/></svg>}
              </button>
              <button className="chat-composer__cancel" type="button"
                onClick={cancel} disabled={loading || stopping || !!pausePhase || controlInFlight.current}
                aria-busy={stopping} aria-label={t(stopping ? "composer.processing" : "composer.stop")}
                title={t(stopping ? "composer.processing" : "composer.stop")}>
                {stopping ? <span className="chat-composer__send-spinner" aria-hidden="true"/>
                  : <Icon name="stop" size={15}/>}
              </button>
            </div>
          : <button className="send-button chat-composer__send" type="button"
              onClick={send}
              aria-busy={sendingImages || sendingText}
              disabled={loading || sendingText || sendingImages || failedImages || (!text.trim() && !images.length && !mcpMentions.length) || !canSend}
              aria-label={t("composer.send")}>
              {sendingImages || sendingText ? <span className="chat-composer__send-spinner" aria-label={t("composer.processing")}/>
                : <svg width="17" height="17" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"
                    aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>}
            </button>}
      </div>
    </div>
    </div>
  </div>
})
