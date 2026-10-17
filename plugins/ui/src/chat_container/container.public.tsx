import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { ChatContainerOptions, ChatRenderItem, TerminalRequestBuffer } from "./types.js"
import { createErrorBanner, ErrorBanner } from "../error_banner/banner.public.js"
import { menuItems } from "./menu_data.js"
import { ChatComposer } from "./composer.public.js"
import { useChatScrollController } from "./scroll_controller.js"
import { createTokenStreamHeight } from "./token_stream_height.js"
import { ToolWorkspaceContext } from "../tools/file_path.shared_leaf.js"
import { RenderToolRow } from "./render_tool_row.js"
import { ThinkingRow } from "../status_response/thinking.js"
import { renderMarkdown } from "./markdown.js"
import { streamFade } from "./stream_fade.js"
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
  fadeReply = false) {
  switch (item.type) {
    case "user":
      return <div className="message user"><span className="user-avatar">U</span><div className="user-bubble">{item.content}</div></div>
    case "tool":
      return <RenderToolRow item={item} terminalRequestBuffer={terminalRequestBuffer}/>
    case "thinking":
      return <ThinkingRow item={item}/>
    case "reply":
      return <div className="message assistant"><div className="assistant-mark">✳</div>
        {fadeReply ? streamFade(item.content) : renderMarkdown(item.content)}
      </div>
  }
  return null
}

/** Keep stable DOM rows mounted while the Render Buffer updates one other ID.
 * snapshot() returns a new array but unchanged row objects retain identity.
 */
const ChatRow = memo(function ChatRow({ item, rowId, terminalRequestBuffer, streamAnimation }: {
  item: ChatRenderItem
  rowId: string
  terminalRequestBuffer?: TerminalRequestBuffer
  streamAnimation?: "flowtoken-fade"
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
    heightOwner.current.capture(item.type === "reply" ? tokenStream : undefined)
  }, [tokenStream?.ownerId, tokenStream?.frame])
  return <div ref={element} data-row-id={rowId}
    data-tool-status={item.type === "tool" ? item.lifecycle?.status : undefined}
    className={`transcript-row transcript-row--${item.type} transcript-row--${item.type === "user" ? "user-bubble-group" : "ai-bubble-group"}`}>
    {renderChatItem(item, terminalRequestBuffer, streamingReply && (!!tokenStream || fadeTail))}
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
  const transcript = useChatScrollController(options, banner)
  const source = options.activityBuffer ?? emptyActivity
  const subscribe = useCallback((listener: () => void) => source.subscribe(() => listener()), [source])
  const getActivity = useCallback(() => source.value(), [source])
  const activity = useSyncExternalStore(subscribe, getActivity, getActivity)
  const inputBuffer = useMemo(() => ({ push(input: Parameters<typeof options.inputBuffer.push>[0]) {
    const id = options.conversationId
    if (!id) {
      options.inputBuffer.push(input)
      return
    }
    options.inputBuffer.push({ ...input, conversationId: id })
  } }), [options.inputBuffer, options.conversationId])

  useEffect(() => () => { if (!options.errorBanner) banner.dispose() }, [banner, options.errorBanner])

  return <ToolWorkspaceContext.Provider value={options.workspacePath}>
    <div className="hh-chat-container" data-conversation-id={options.conversationId ?? undefined}>
    <div className="chat-transcript-region">
    <div className="chat-transcript" ref={transcript.scroll} onScroll={transcript.onScroll} onWheel={transcript.onWheel}>
      <div className="transcript-inner">
        {transcript.rows.length === 0 && <div className="empty-chat">
          <h2>Where should we begin?</h2>
          <p>Ask anything, explore an idea, or start building.</p>
        </div>}
        {transcript.rows.map((item) => {
          // Keep the mounted FlowToken instance and DOM anchor through
          // provisional -> durable and streaming -> completed transitions.
          const rowId = transcript.renderRowId(item)
          return <ChatRow key={rowId} rowId={rowId} item={item}
            streamAnimation={options.streamAnimation}
            terminalRequestBuffer={options.terminalRequestBuffer}/>
        })}
        {!transcript.hasNewer && (activity || options.scrollMode === "tui") &&
          <div className="activity-row">
            <span className="activity-row__text">{activity}</span>
          </div>}
      </div>
    </div>
    {options.transcriptOverlay}
    </div>
    <ChatComposer composerItems={composerItems} inputBuffer={inputBuffer} canSend={options.canSend ?? true}
      placeholder={options.placeholder}
      addPanelItems={options.addPanelItems} onAddPanelSelect={options.onAddPanelSelect}
      pinToBottom={transcript.pinToBottom} onPageUp={transcript.pageUp} onPageDown={transcript.pageDown}/>
    <ErrorBanner banner={banner} copyText={options.copyText}/>
    </div>
  </ToolWorkspaceContext.Provider>
}

export const createChatContainer = (options: ChatContainerOptions) => <ChatContainer {...options}/>
export const chatContainer = createChatContainer
