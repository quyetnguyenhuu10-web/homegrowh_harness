/** @jsxImportSource @opentui/solid */

import "opentui-spinner/solid"
import { For, Match, Show, Switch, createMemo, createSignal, onCleanup } from "solid-js"
import { useKeyboard } from "@opentui/solid"
import type { ScrollBoxRenderable, TextRenderable } from "@opentui/core"
import type { ChatApi } from "./chat-api.js"
import { AssistantBubble, ThoughtBubble, UserBubble } from "./message-ui.js"
import { ToolView } from "./tool-ui.js"
import { theme } from "./theme.js"

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

export function ChatView(props: { chat: ChatApi; report(error: unknown): void }) {
  const [revision, setRevision] = createSignal(0)
  const workspace = props.chat.workspace
  let scroll: ScrollBoxRenderable | undefined
  let statusText: TextRenderable | undefined
  const rowText = new Map<string, TextRenderable>()
  let paging = false
  let anchorTimer: ReturnType<typeof setTimeout> | undefined

  const viewportHeight = () => scroll
    ? Math.max(1, scroll.viewport.getLayoutNode().getComputedLayout().height)
    : 1

  const atRenderBufferEnd = () => {
    if (!scroll || !workspace.latestVisible) return false
    const maxScrollTop = Math.max(0, scroll.scrollHeight - viewportHeight())
    return scroll.scrollTop >= maxScrollTop
  }

  const followLatest = () => {
    if (!workspace.latestVisible) return
    queueMicrotask(() => {
      if (!scroll) return
      scroll.stickyStart = "bottom"
      scroll.stickyScroll = true
    })
  }

  const statusColor = (text: string) => text === "Request failed"
    ? theme.error
    : text === "Request finished" ? theme.success : theme.muted

  const unsubscribe = workspace.subscribe((id, text) => {
    if (id === "$status") {
      if (!text) {
        if (statusText && !statusText.isDestroyed) statusText.content = ""
        setRevision(value => value + 1)
        followLatest()
        return
      }
      if (statusText && !statusText.isDestroyed && text !== undefined) {
        statusText.content = text
        statusText.fg = statusColor(text)
      } else {
        // A snapshot/tool transition can replace the tail of the timeline.
        // Never write through a ref owned by a destroyed Solid renderable.
        statusText = undefined
        setRevision(value => value + 1)
      }
      followLatest()
      return
    }
    if (id && text !== undefined && workspace.latestVisible) {
      const target = rowText.get(id)
      if (target && !target.isDestroyed) {
        target.content = text
        followLatest()
        return
      }
      if (target?.isDestroyed) rowText.delete(id)
    }
    setRevision(value => value + 1)
    followLatest()
  })
  onCleanup(unsubscribe)

  const statusTimer = setInterval(() => {
    if (statusText?.isDestroyed) statusText = undefined
    const text = workspace.statusText()
    if (statusText && workspace.latestVisible && text) statusText.content = text
  }, 100)
  onCleanup(() => clearInterval(statusTimer))

  const rows = createMemo(() => { revision(); return workspace.view() })
  const timelineRows = createMemo(() => rows().filter(item => item.kind !== "status"))
  const statusVisible = createMemo(() => { revision(); return workspace.status !== null })
  onCleanup(() => { if (anchorTimer) clearTimeout(anchorTimer) })

  async function page(direction: "older" | "newer") {
    if (paging || !scroll) return
    paging = true
    const anchor = scroll.getChildren().find(child => child.y + child.height > scroll!.viewport.y)
    const offset = anchor ? anchor.y - scroll.viewport.y : 0
    try {
      await workspace.page(direction)
      anchorTimer = setTimeout(() => {
        if (scroll && anchor) {
          const retained = scroll.getChildren().find(child => child.id === anchor.id)
          if (retained) scroll.scrollTop += retained.y - scroll.viewport.y - offset
        }
        paging = false
      }, 0)
    } catch (cause) { paging = false; props.report(cause) }
  }

  useKeyboard(event => {
    if (event.name === "pageup") { event.preventDefault(); void page("older") }
    if (event.name === "pagedown") { event.preventDefault(); void page("newer") }
    if (event.name === "end") {
      event.preventDefault()
      void workspace.latest().then(() => queueMicrotask(() => {
        if (!scroll) return
        scroll.stickyStart = "bottom"
        scroll.stickyScroll = true
        scroll.scrollTop = Math.max(0, scroll.scrollHeight - viewportHeight())
      })).catch(props.report)
    }
  })

  return (
    <scrollbox id="chat-scroll" ref={value => {
      scroll = value
      value.stickyStart = "bottom"
      value.stickyScroll = true
    }} width="100%" flexGrow={1} minHeight={0}
      stickyScroll={true} stickyStart="bottom" scrollX={false}
      contentOptions={{ flexDirection: "column", width: "100%" }}
      onMouseScroll={() => queueMicrotask(() => {
        if (!scroll) return
        if (scroll.scrollTop <= 0) void page("older")
        else if (atRenderBufferEnd()) void page("newer")
      })}>
      <For each={timelineRows()}>{(item, index) => (
        <box id={item.id} width="100%" flexShrink={0} flexDirection="column">
          <Switch>
            <Match when={item.kind === "user"}>
              <UserBubble content={item.text} first={index() === 0} />
            </Match>
            <Match when={item.kind === "reasoning"}>
              <ThoughtBubble content={item.text} durationMs={item.durationMs} />
            </Match>
            <Match when={item.kind === "assistant"}>
              <AssistantBubble content={item.text} />
            </Match>
            <Match when={item.kind === "summary"}>
              <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0}>
                <text width="100%" wrapMode="word" fg={theme.muted}>{item.text}</text>
              </box>
            </Match>
            <Match when={item.kind === "tool"}>
              <ToolView tool={item.tool!} />
            </Match>
          </Switch>
        </box>
      )}</For>
      <box id="$status-slot" width="100%" height={2} paddingLeft={3} paddingTop={1} flexDirection="row" gap={1} flexShrink={0}>
        <Show when={statusVisible()}>
          <spinner frames={SPINNER_FRAMES} interval={80} color={theme.muted} />
          <text ref={(value: TextRenderable) => { statusText = value }} fg={statusColor(workspace.statusText())}>{workspace.statusText()}</text>
        </Show>
      </box>
    </scrollbox>
  )
}
