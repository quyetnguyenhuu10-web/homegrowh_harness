/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"

import type { ChatContainerOptions } from "./types.js"
import { createErrorBanner, ErrorBanner } from "../error_banner/index.js"
import { ChatComposer, type ChatComposerModelMenuRequest } from "./composer.js"
import { ModelMenu } from "../menu_model/index.js"
import { menuItems } from "./menu_data.js"
import { createChatScrollController } from "./scroll_controller.js"
import { renderChatItem } from "./render_item.js"
import { ACTIVITY_SPINNER, CHAT_THEME } from "./theme.js"
import { tuiError } from "../error.js"

export type * from "./types.js"
export {
  createChatActivityBuffer,
  createChatContextUsageBuffer,
  createChatRenderBuffer,
} from "./buffers.js"

/** Composition root: the transcript and composer own their respective behaviors. */
export function createChatContainer(options: ChatContainerOptions): JSX.Element {
  if (options.menuData && options.composerItems) {
    throw tuiError("create_chat_container", "Provide menuData or composerItems, not both")
  }
  const composerItems = options.menuData ? menuItems(options.menuData) : options.composerItems
  const transcript = createChatScrollController(options)
  const banner = options.errorBanner ?? createErrorBanner()
  const unsubscribeBanner = options.renderBuffer.subscribe((change) => {
    if (change.type !== "error_banner") return
    const { summary, raw, status } = change.item
    banner.show(summary, raw, status)
  })
  onCleanup(() => {
    unsubscribeBanner()
    if (options.errorBanner === undefined) banner.dispose()
  })
  const [activity, setActivity] = createSignal(options.activityBuffer?.value() ?? "")
  const [activityFrame, setActivityFrame] = createSignal(0)
  const [modelMenu, setModelMenu] = createSignal<ChatComposerModelMenuRequest | null>(null)

  onMount(() => {
    const timer = setInterval(() => {
      setActivityFrame((current) => (current + 1) % ACTIVITY_SPINNER.length)
    }, 80)
    onCleanup(() => clearInterval(timer))
  })
  const unsubscribeActivity = options.activityBuffer?.subscribe(setActivity)
  onCleanup(() => unsubscribeActivity?.())

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={CHAT_THEME.background}
    >
      <scrollbox
        id="chat-scroll"
        ref={(value: ScrollBoxRenderable) => transcript.setScroll(value)}
        flexGrow={1}
        width="100%"
        scrollX={false}
        scrollY={true}
        stickyScroll={true}
        stickyStart="bottom"
        contentOptions={{
          flexDirection: "column",
          width: "100%",
        }}
        onMouseScroll={transcript.onMouseScroll}
        onSizeChange={function(this: ScrollBoxRenderable) {
          transcript.onSizeChange(this)
        }}
      >
        <For each={transcript.renderItems()}>
          {(item) => (
            <box
              id={transcript.renderRowId(item)}
              width="100%"
              flexShrink={0}
              flexDirection="column"
            >
              {renderChatItem(item)}
            </box>
          )}
        </For>
        <Show when={!transcript.hasNewer()}>
          <box
            id="chat-activity-row"
            width="100%"
            height={1}
            flexShrink={0}
            paddingLeft={3}
          >
            <text fg={CHAT_THEME.muted}>
              {activity().length === 0
                ? ""
                : `${ACTIVITY_SPINNER[activityFrame()]} ${activity()}`}
            </text>
          </box>
        </Show>
      </scrollbox>

      <box width="100%" height={2} flexShrink={0} />

      <ChatComposer
        composerItems={composerItems}
        placeholder={options.placeholder}
        inputBuffer={options.inputBuffer}
        pinToBottom={transcript.pinToBottom}
        onPageUp={transcript.pageUp}
        onPageDown={transcript.pageDown}
        onModelMenuChange={setModelMenu}
      />
      <Show when={modelMenu()}>
        {(menu) => (
          <box
            id="chat-model-overlay"
            position="absolute"
            bottom={9}
            left={2}
            width="75%"
            maxWidth={76}
            zIndex={100}
            shouldFill={false}
          >
            <ModelMenu
              models={menu().models}
              selectedModelId={menu().selectedModelId}
              onSelect={(model) => menu().select(model.model_id)}
              onClose={() => menu().close()}
            />
          </box>
        )}
      </Show>
      <ErrorBanner banner={banner} />
    </box>
  )
}

export const chatContainer = createChatContainer
