import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { ChatContainerOptions, ChatRenderItem, TerminalRequestBuffer } from "./types.js"
import { createErrorBanner, ErrorBanner } from "../error_banner/banner.public.js"
import { menuItems } from "./menu_data.js"
import { ChatComposer } from "./composer.public.js"
import { useComposerDock } from "./composer_dock.js"
import { useChatScrollController } from "./scroll_controller.js"
import { TranscriptCommitBoundary } from "./transcript_commit.js"
import { createTokenStreamHeight, createTokenStreamHeightBatch, type CaptureTokenHeight } from "./token_stream_height.js"
import { ToolWorkspaceContext, fileName } from "../tools/file_path.shared_leaf.js"
import { RenderToolRow } from "./render_tool_row.js"
import { approvalsForToolGroup } from "./workspace_access_inline.js"
import { latestTodoTasks } from "../tools/todo_write/todo_popup.js"
import { ThinkingRow } from "../status_response/thinking.js"
import { renderMarkdown } from "./markdown.js"
import { streamFade } from "./stream_fade.js"
import { ChatTranscriptSkeleton } from "./skeleton.public.js"
import { ToolGroupScroll, expandReadToolRows, groupToolRuns } from "./tool_group_scroll.js"
import { UserBubble } from "./user_bubble.js"
import { Icon } from "../icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./styles.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./theme.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./bubble_group_spacing.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./tool_group_spacing.css"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "../tools/styles.css"

export type * from "./types.js"
export { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "./buffers.js"

const emptyActivity = { value: () => "", subscribe: (_listener: (value: string) => void) => () => {} }

/** Public transcript composition: call the independent tool/thinking presenters. */
function renderChatItem(item: ChatRenderItem, terminalRequestBuffer?: TerminalRequestBuffer,
  fadeReply = false, copyText?: (text: string) => Promise<void>, captureHeight?: CaptureTokenHeight,
  imageUrl?: (id: string) => string) {
  switch (item.type) {
    case "user":
      return <div className="message user"><span className="user-avatar">U</span>
        {item.images?.length ? <div className="user-image-message">
          <div className="user-images">{item.images.map(image =>
            <img key={image.id} src={imageUrl?.(image.id)} alt="Ảnh đã gửi" loading="eager" decoding="sync"/>)}</div>
          {item.content && <UserBubble content={item.content}/>}
        </div> : <UserBubble content={item.content}/>}
      </div>
    case "tool":
      return <RenderToolRow item={item} terminalRequestBuffer={terminalRequestBuffer} copyText={copyText}/>
    case "thinking":
      return <ThinkingRow item={item} captureHeight={captureHeight}/>
    case "reply":
      return <div className="message assistant"><div className="assistant-mark">✳</div>
        {fadeReply ? streamFade(item.content, copyText) : renderMarkdown(item.content, copyText)}
      </div>
  }
  return null
}

/** Keep stable DOM rows mounted while the Render Buffer updates one other ID.
 * snapshot() returns a new array but unchanged row objects retain identity.
 */
const ChatRow = memo(function ChatRow({ item, rowId, terminalRequestBuffer, streamAnimation,
  copyText, captureHeight, imageUrl }: {
  item: ChatRenderItem
  rowId: string
  terminalRequestBuffer?: TerminalRequestBuffer
  streamAnimation?: "flowtoken-fade"
  copyText?: (text: string) => Promise<void>
  captureHeight: CaptureTokenHeight
  imageUrl?: (id: string) => string
}) {
  const element = useRef<HTMLDivElement>(null)
  const heightOwner = useRef<ReturnType<typeof createTokenStreamHeight> | null>(null)
  const tokenStream = item.type === "reply" || item.type === "thinking" ? item.tokenStream : undefined
  const streamingReply = item.type === "reply" && streamAnimation === "flowtoken-fade"
  const [fadeTail, setFadeTail] = useState(() => streamingReply && !!tokenStream)
  useEffect(() => {
    if (!streamingReply) return undefined
    if (tokenStream) {
      setFadeTail(true)
      return undefined
    }
    if (!fadeTail) return undefined
    // Last fragment keeps its entire 400ms fade even when the native request
    // and DB snapshot complete in the same frame. Historical rows never fade.
    const timer = setTimeout(() => setFadeTail(false), 400)
    return () => clearTimeout(timer)
  }, [streamingReply, tokenStream?.ownerId, tokenStream?.frame, fadeTail])
  useLayoutEffect(() => {
    const node = element.current
    if (!node) return
    heightOwner.current ??= createTokenStreamHeight(node)
    // Thinking owns its floor inside the disclosure body. A floor on this
    // outer row would prevent a user from collapsing the thinking content.
    captureHeight(heightOwner.current, item.type === "reply" ? tokenStream : undefined)
  }, [tokenStream?.ownerId, tokenStream?.frame])
  return <div ref={element} data-row-id={rowId}
    data-tool-status={item.type === "tool" ? item.lifecycle?.status : undefined}
    className={`transcript-row transcript-row--${item.type} transcript-row--${item.type === "user" ? "user-bubble-group" : "ai-bubble-group"}`}>
    {renderChatItem(item, terminalRequestBuffer, streamingReply && (!!tokenStream || fadeTail),
      copyText, captureHeight, imageUrl)}
  </div>
})

/** Composition root only; transcript, composer, menus and banner own their logic. */
export function ChatContainer(options: ChatContainerOptions) {
  if (options.menuData && options.composerItems) {
    throw Error("Provide menuData or composerItems, not both")
  }
  const composerItems = useMemo(() => options.menuData ? menuItems(options.menuData) : [...(options.composerItems ?? [])],
    [options.menuData, options.composerItems])
  const [banner] = useState(() => options.errorBanner ?? createErrorBanner())
  const [tokenHeights] = useState(createTokenStreamHeightBatch)
  useEffect(() => () => tokenHeights.clear(), [tokenHeights])
  const transcript = useChatScrollController(options, banner)
  const composerDock = useComposerDock(transcript.onOverlayResize)
  const workspaceAccessApprovals = approvalsForToolGroup(transcript.rows, options.pendingWorkspaceAccess ?? [])
  // Todo is a session-scoped overlay, never a checklist inherited from an earlier Send.
  const activeRowIndex = options.activeSession ? transcript.rows.findIndex(row =>
    row.type === "user" && (row.inputId === options.activeSession?.sendId
      || row.id === options.activeSession?.sendId)) : -1
  const activeTodoTasks = activeRowIndex < 0 ? undefined
    : latestTodoTasks(transcript.rows.slice(activeRowIndex + 1))
  const source = options.activityBuffer ?? emptyActivity
  const subscribe = useCallback((listener: () => void) => source.subscribe(() => listener()), [source])
  const getActivity = useCallback(() => source.value(), [source])
  const activity = useSyncExternalStore(subscribe, getActivity, getActivity)
  const inputBuffer = useMemo(() => ({ push(input: Parameters<typeof options.inputBuffer.push>[0]) {
    const id = options.conversationId
    if (!id) {
      return options.inputBuffer.push(input)
    }
    return options.inputBuffer.push({ ...input, conversationId: id })
  } }), [options.inputBuffer, options.conversationId])

  useEffect(() => () => { if (!options.errorBanner) banner.dispose() }, [banner, options.errorBanner])

  return <ToolWorkspaceContext.Provider value={options.workspacePath}>
    <div className="hh-chat-container" data-conversation-id={options.conversationId ?? undefined}>
    <header className="chat-header">
      <h1 className="chat-header__title" title={options.conversationTitle}>{options.conversationTitle}</h1>
      {options.onExtensionRailToggle && <div className="chat-header__layout-actions">
        <button type="button"
          className="chat-header__right-panel" onClick={options.onExtensionRailToggle}
          aria-label={options.extensionRailOpen ? "Ẩn thanh icon Extension" : "Hiện thanh icon Extension"}
          title={options.extensionRailOpen ? "Ẩn thanh icon Extension" : "Hiện thanh icon Extension"}
          aria-pressed={!!options.extensionRailOpen}>
          <span className="chat-header__layout-icon chat-header__layout-icon--extension"><Icon name="panel-right" size={20}/></span>
        </button>
      </div>}
    </header>
    <div className="chat-transcript-region">
    <div className="chat-transcript" ref={transcript.scroll}
      onClickCapture={transcript.onDisclosureClick} onPointerDownCapture={transcript.onPointerDown}
      onScroll={transcript.onScroll} onWheel={transcript.onWheel}>
      <TranscriptCommitBoundary rows={transcript.rows} capture={transcript.captureBeforeRowsCommit}
        committed={transcript.rowsCommitted}>
      <div className="transcript-inner">
        {transcript.rows.length === 0 && (options.transcriptLoading ? <ChatTranscriptSkeleton spinnerOnly/> : <div className="empty-chat">
          <h2>Homegrowth harness</h2>
          {options.workspacePath
            ? <p>Bắt đầu với dự án của bạn{" "}
                {options.onOpenRepository
                  ? <button type="button" className="empty-chat__repository-link"
                      title={options.workspacePath}
                      onClick={() => { if (options.workspacePath) options.onOpenRepository?.(options.workspacePath) }}>
                      {fileName(options.workspacePath)}
                    </button>
                  : <span className="empty-chat__repository-name" title={options.workspacePath}>
                      {fileName(options.workspacePath)}
                    </span>}
              </p>
            : <p>Bắt đầu cuộc trò chuyện mới</p>}
        </div>)}
        {groupToolRuns(transcript.rows).map((group, groupIndex, groups) => {
          const first = group[0]!
          const rowId = transcript.renderRowId(first)
          const visibleItems = expandReadToolRows(group)
          const rendered = visibleItems.map(item => <ChatRow key={transcript.renderRowId(item)}
            rowId={transcript.renderRowId(item)} item={item} captureHeight={tokenHeights.capture}
            streamAnimation={options.streamAnimation}
            terminalRequestBuffer={options.terminalRequestBuffer} copyText={options.copyText}
            imageUrl={options.imageUrl}/> )
           return first.type === "tool" && first.name !== "cancel"
            ? <ToolGroupScroll key={rowId} rowId={rowId} items={visibleItems}
              running={!transcript.hasNewer && groupIndex === groups.length - 1
                && (options.canCancel || visibleItems.some(item => item.type === "tool" && item.lifecycle?.status === "running"))}>
                {rendered}
              </ToolGroupScroll>
            : rendered[0]
        })}
        <div className="activity-row" data-active={!transcript.hasNewer && Boolean(activity)} role="status" aria-live="polite">
          <span className="activity-row__text">{!transcript.hasNewer ? activity : ""}</span>
        </div>
      </div>
      </TranscriptCommitBoundary>
    </div>
    {options.transcriptOverlay}
    </div>
    <div className="chat-composer-dock" ref={composerDock}>
    <ChatComposer key={options.composerSelectionKey} composerItems={composerItems} inputBuffer={inputBuffer}
      queuedDrafts={options.queuedDrafts}
      canSend={options.canSend ?? true} canCancel={options.canCancel} loading={options.composerLoading}
      activeSession={options.activeSession}
      modelCatalogLoading={options.modelCatalogLoading}
      onModelSelectionChange={options.onModelSelectionChange}
      onAccessSelectionChange={options.onAccessSelectionChange}
      onHostLoopbackSelectionChange={options.onHostLoopbackSelectionChange}
      pendingWorkspaceAccess={workspaceAccessApprovals}
      onWorkspaceAccessDecision={options.onWorkspaceAccessDecision}
      pendingExtensionDeploy={options.pendingExtensionDeploy}
      onExtensionDeployDecision={options.onExtensionDeployDecision}
      todoTasks={activeTodoTasks}
      placeholder={options.placeholder}
      addPanelItems={options.addPanelItems} onAddPanelSelect={options.onAddPanelSelect}
      uploadImage={options.uploadImage} onImageError={options.onImageError}
      pinToBottom={transcript.pinToBottom} onPageUp={transcript.pageUp} onPageDown={transcript.pageDown}/>
    </div>
    <ErrorBanner banner={banner} copyText={options.copyText} persistenceWarning={options.persistenceWarning}/>
    </div>
  </ToolWorkspaceContext.Provider>
}

export const createChatContainer = (options: ChatContainerOptions) => <ChatContainer {...options}/>
export const chatContainer = createChatContainer
