import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import type { ChatContainerOptions } from "./types.js"
import { createErrorBanner, ErrorBanner } from "../error_banner/index.js"
import { menuItems } from "./menu_data.js"
import { ChatComposer } from "./composer.js"
import { renderChatItem } from "./render_item.js"
import { useChatScrollController } from "./scroll_controller.js"
import { ToolWorkspaceContext } from "../tools/file_path.js"
import "./styles.css"
import "./theme.css"
import "../tools/styles.css"

export type * from "./types.js"
export { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "./buffers.js"

const emptyActivity = { value: () => "", subscribe: (_listener: (value: string) => void) => () => {} }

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

  useEffect(() => () => { if (!options.errorBanner) banner.dispose() }, [banner, options.errorBanner])

  return <ToolWorkspaceContext.Provider value={options.workspacePath}>
    <div className="hh-chat-container">
    <div className="chat-transcript" ref={transcript.scroll} onScroll={transcript.onScroll} onWheel={transcript.onWheel}>
      <div className="transcript-inner">
        {transcript.rows.length === 0 && <div className="empty-chat">
          <div className="empty-logo">✳</div><h2>Where should we begin?</h2>
          <p>Ask anything, explore an idea, or start building.</p>
        </div>}
        {transcript.rows.map((item) => <div key={transcript.renderRowId(item)}
          data-row-id={transcript.renderRowId(item)} className={`transcript-row transcript-row--${item.type}`}>
          {renderChatItem(item)}
        </div>)}
        {activity && !transcript.hasNewer && <div className="activity-row"><span className="spinner"/> {activity}</div>}
      </div>
    </div>
    <ChatComposer composerItems={composerItems} inputBuffer={options.inputBuffer} placeholder={options.placeholder}
      pinToBottom={transcript.pinToBottom} onPageUp={transcript.pageUp} onPageDown={transcript.pageDown}/>
    <ErrorBanner banner={banner}/>
    </div>
  </ToolWorkspaceContext.Provider>
}

export const createChatContainer = (options: ChatContainerOptions) => <ChatContainer {...options}/>
export const chatContainer = createChatContainer
