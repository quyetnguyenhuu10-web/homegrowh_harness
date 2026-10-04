/** @jsxImportSource @opentui/solid */

import type { Renderable, ScrollBoxRenderable, SelectRenderable, TextareaRenderable } from "@opentui/core"
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid"
import { For, Index, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { createMutable } from "solid-js/store"

import { copyError, ErrorBanner, errorNotice, type ErrorNotice } from "./error-banner.js"
import { MessageView } from "./message-ui.js"
import { HarnessRuntime } from "./runtime.js"
import type { ConversationAccess, ConversationTimelineItem, ToolActivity } from "./runtime.js"
import { LiveTimelineReducer, type LiveTimelinePatch } from "./runtime/live-timeline.js"
import { timelineItemId } from "./runtime/timeline.js"
import { theme } from "./theme.js"
import { ToolView } from "./tool-ui.js"

const PLACEHOLDERS = [
  "Ask Homegrowh Harness anything",
  "Fix a bug in this workspace",
  "Inspect the current architecture",
]

const BRAND_LOGO_LINES = (await Bun.file(new URL("./logo", import.meta.url)).text())
  .split(/\r?\n/)
  .map((line) => line.trimEnd())
const BRAND_LOGO = BRAND_LOGO_LINES.join("\n").trimEnd()
const BRAND_LOGO_WIDTH = Math.max(...BRAND_LOGO_LINES.map((line) => line.length))
const BRAND_LOGO_HEIGHT = BRAND_LOGO.split(/\r?\n/).length

type HomeProps = {
  harness: HarnessRuntime
}

type TimelineItem = ConversationTimelineItem
const STREAM_VIEW_FRAME_MS = 33

function TimelineList(props: {
  items: TimelineItem[]
  first: boolean
  pending: boolean
}) {
  const ids = createMemo(() => props.items.map(timelineItemId))
  const byId = createMemo(() => new Map(
    props.items.map((item) => [timelineItemId(item), item] as const),
  ))

  return (
    <For each={ids()}>{(id, index) => {
      const item = createMemo(() => byId().get(id))
      return (
        <Show when={item()}>
          {(current) => (
            <box id={id} width="100%" flexShrink={0} flexDirection="column">
              <Show
                when={current().type === "tool"}
                fallback={
                  <Show when={current().type === "message"}>
                    <MessageView
                      role={(current() as Extract<TimelineItem, { type: "message" }>).role}
                      content={(current() as Extract<TimelineItem, { type: "message" }>).content}
                      first={props.first && index() === 0}
                      pending={props.pending && (current() as Extract<TimelineItem, { type: "message" }>).role === "assistant"}
                      activityLabel={(current() as Extract<TimelineItem, { type: "message" }>).activityLabel}
                      reasoning={(current() as Extract<TimelineItem, { type: "message" }>).reasoning}
                      reasoningDone={(current() as Extract<TimelineItem, { type: "message" }>).reasoningDone}
                      reasoningStartedAt={(current() as Extract<TimelineItem, { type: "message" }>).reasoningStartedAt}
                      reasoningEndedAt={(current() as Extract<TimelineItem, { type: "message" }>).reasoningEndedAt}
                    />
                  </Show>
                }
              >
                <ToolView tool={(current() as Extract<TimelineItem, { type: "tool" }>).tool} />
              </Show>
            </box>
          )}
        </Show>
      )
    }}</For>
  )
}

function LiveTimelineList(props: {
  items: TimelineItem[]
  first: boolean
  pending: boolean
}) {
  return (
    <Index each={props.items}>{(current, index) => {
      const id = () => timelineItemId(current())
      return (
        <box id={id()} width="100%" flexShrink={0} flexDirection="column">
          <Show
            when={current().type === "tool"}
            fallback={
              <Show when={current().type === "message"}>
                <MessageView
                  role={(current() as Extract<TimelineItem, { type: "message" }>).role}
                  content={(current() as Extract<TimelineItem, { type: "message" }>).content}
                  first={props.first && index === 0}
                  pending={props.pending && (current() as Extract<TimelineItem, { type: "message" }>).role === "assistant"}
                  activityLabel={(current() as Extract<TimelineItem, { type: "message" }>).activityLabel}
                  reasoning={(current() as Extract<TimelineItem, { type: "message" }>).reasoning}
                  reasoningDone={(current() as Extract<TimelineItem, { type: "message" }>).reasoningDone}
                  reasoningStartedAt={(current() as Extract<TimelineItem, { type: "message" }>).reasoningStartedAt}
                  reasoningEndedAt={(current() as Extract<TimelineItem, { type: "message" }>).reasoningEndedAt}
                />
              </Show>
            }
          >
            <ToolView tool={(current() as Extract<TimelineItem, { type: "tool" }>).tool} />
          </Show>
        </box>
      )
    }}</Index>
  )
}

function sameTimelineItem(current: TimelineItem, next: TimelineItem) {
  if (current.type !== next.type) return false
  if (current.type === "message" && next.type === "message") {
    return current.role === next.role
      && current.content === next.content
      && current.reasoning === next.reasoning
      && current.reasoningDone === next.reasoningDone
      && current.reasoningStartedAt === next.reasoningStartedAt
      && current.reasoningEndedAt === next.reasoningEndedAt
  }
  if (current.type === "tool" && next.type === "tool") {
    return current.tool.name === next.tool.name
      && current.tool.status === next.tool.status
      && current.tool.callPresent === next.tool.callPresent
      && current.tool.resultPresent === next.tool.resultPresent
      && current.tool.title === next.tool.title
      && current.tool.output === next.tool.output
      && current.tool.error === next.tool.error
      && JSON.stringify(current.tool.input) === JSON.stringify(next.tool.input)
      && JSON.stringify(current.tool.metadata) === JSON.stringify(next.tool.metadata)
  }
  return false
}

function reuseResidentOverlap(current: TimelineItem[], next: TimelineItem[]) {
  const currentById = new Map(current.map((item) => [timelineItemId(item), item] as const))
  return next.map((item) => {
    const resident = currentById.get(timelineItemId(item))
    return resident && sameTimelineItem(resident, item) ? resident : item
  })
}

function mergeTransitionWindows(
  current: TimelineItem[],
  next: TimelineItem[],
  direction: "older" | "newer",
) {
  const currentIds = new Set(current.map(timelineItemId))
  if (direction === "older") {
    return [...next.filter((item) => !currentIds.has(timelineItemId(item))), ...current]
  }
  return [...current, ...next.filter((item) => !currentIds.has(timelineItemId(item)))]
}

function layoutScreenY(renderable: Renderable) {
  let y = 0
  let current: Renderable | null = renderable
  while (current) {
    const layout = current.getLayoutNode().getComputedLayout()
    y += layout.top + current.translateY
    current = current.parent
  }
  return y
}

function refreshScrollGeometry(renderer: ReturnType<typeof useRenderer>, scroll: ScrollBoxRenderable) {
  renderer.root.calculateLayout()
  const content = scroll.content.getLayoutNode().getComputedLayout()
  const viewport = scroll.viewport.getLayoutNode().getComputedLayout()
  scroll.verticalScrollBar.viewportSize = Math.max(1, viewport.height)
  scroll.verticalScrollBar.scrollSize = Math.max(1, content.height)
}

export function Home(props: HomeProps) {
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const liveReducer = new LiveTimelineReducer()
  const [placeholderIndex, setPlaceholderIndex] = createSignal(0)
  const [value, setValue] = createSignal("")
  const [palette, setPalette] = createSignal<"commands" | "permission" | "model" | null>(null)
  const [access, setAccess] = createSignal<ConversationAccess | null>(props.harness.access)
  const [modelId, setModelId] = createSignal<string | null>(props.harness.modelId)
  const [historyTimeline, setHistoryTimeline] = createSignal<TimelineItem[]>(props.harness.timeline)
  const liveTimeline = createMutable<{ items: TimelineItem[] }>({ items: [] })
  const [timelineOffset, setTimelineOffset] = createSignal(props.harness.timelineWindow.offset)
  const [hasOlderTimeline, setHasOlderTimeline] = createSignal(props.harness.timelineWindow.hasOlder)
  const [hasNewerTimeline, setHasNewerTimeline] = createSignal(props.harness.timelineWindow.hasNewer)
  const [pagingTimeline, setPagingTimeline] = createSignal(false)
  const [running, setRunning] = createSignal(false)
  const [configuring, setConfiguring] = createSignal(false)
  const [status, setStatus] = createSignal("Ready")
  const [activeError, setActiveError] = createSignal<ErrorNotice | null>(null)
  const [errorCopied, setErrorCopied] = createSignal(false)
  let nextErrorId = 1
  let errorTimer: ReturnType<typeof setTimeout> | undefined
  let textarea: TextareaRenderable | undefined
  let menu: SelectRenderable | undefined
  let chatScroll: ScrollBoxRenderable | undefined
  let livePublishTimer: ReturnType<typeof setTimeout> | undefined
  let livePublishPending = false
  let pendingTimelineTrim: {
    target: TimelineItem[]
    direction: "older" | "newer"
  } | null = null

  const composerWidth = createMemo(() => Math.max(36, Math.min(75, dimensions().width - 4)))
  const chatWidth = createMemo(() => Math.max(48, dimensions().width - 4))
  const errorBannerWidth = createMemo(() => Math.max(44, Math.min(100, dimensions().width - 6)))
  const paletteRows = createMemo(() => {
    if (palette() === null) return 0
    const selectRows = palette() === "model" ? Math.min(10, Math.max(4, modelOptions().length * 2)) : 7
    return selectRows + 3
  })
  const composerHeight = createMemo(() => 6 + paletteRows())
  const contentHeight = createMemo(() => Math.max(1, dimensions().height - composerHeight()))
  const idleTopHeight = createMemo(() => Math.max(
    0,
    Math.floor((dimensions().height - (BRAND_LOGO_HEIGHT + 2 + composerHeight())) / 2),
  ))
  const idleBottomHeight = createMemo(() => Math.max(
    0,
    dimensions().height - idleTopHeight() - BRAND_LOGO_HEIGHT - 2 - composerHeight(),
  ))
  const workspacePath = createMemo(() => props.harness.workspace.replace(/\\/g, "/"))
  const chatMode = createMemo(() => historyTimeline().length > 0 || liveTimeline.items.length > 0)

  const permissionOptions = [
    { name: "Approval required", description: "Read/write workspace; no network", value: "approval_required" },
    { name: "Full access", description: "Read/write workspace + internet client", value: "full_access" },
    { name: "Read only", description: "Read-only workspace; no network", value: "read_only" },
  ] satisfies Array<{ name: string; description: string; value: ConversationAccess }>

  const modelOptions = createMemo(() => props.harness.models.map((model) => ({
    name: model.name,
    description: `${model.provider} · ${model.model_id}`,
    value: model.model_id,
  })))
  const activeModelName = createMemo(() => {
    const active = modelId()
    if (!active) return null
    return props.harness.models.find((model) => model.model_id === active)?.name ?? active
  })
  const composerStatus = createMemo(() => running() || configuring() ? "" : "enter send")

  const commandOptions = [
    { name: "\\permission", description: "Choose workspace permission", value: "permission" },
    { name: "\\model", description: "Choose model", value: "model" },
  ]

  const reportError = (error: unknown) => {
    setActiveError(errorNotice(error, nextErrorId++))
    setErrorCopied(false)
    if (errorTimer !== undefined) clearTimeout(errorTimer)
    errorTimer = setTimeout(() => {
      setActiveError(null)
      setErrorCopied(false)
      errorTimer = undefined
    }, 10_000)
  }

  const copyActiveError = async () => {
    const current = activeError()
    if (!current) return
    setErrorCopied(await copyError(renderer, current))
  }

  const syncTimelineWindowState = () => {
    const window = props.harness.timelineWindow
    setTimelineOffset(window.offset)
    setHasOlderTimeline(window.hasOlder)
    setHasNewerTimeline(window.hasNewer)
  }

  const trimTimelineBufferIfSafe = () => {
    if (!pendingTimelineTrim || !chatScroll || pagingTimeline()) return

    const current = historyTimeline()
    const target = pendingTimelineTrim.target
    const targetIds = new Set(target.map(timelineItemId))
    const extras = current.filter((item) => !targetIds.has(timelineItemId(item)))
    if (extras.length === 0) {
      pendingTimelineTrim = null
      return
    }

    const viewportTop = chatScroll.viewport.screenY
    const viewportBottom = viewportTop + chatScroll.viewport.height
    const direction = pendingTimelineTrim.direction
    let safe = false

    if (direction === "older") {
      const firstExtra = chatScroll.content.findDescendantById(timelineItemId(extras[0]!))
      safe = firstExtra !== undefined && firstExtra.screenY >= viewportBottom
    } else {
      const lastExtra = chatScroll.content.findDescendantById(timelineItemId(extras[extras.length - 1]!))
      safe = lastExtra !== undefined && lastExtra.screenY + lastExtra.height <= viewportTop
    }

    if (!safe) return

    const stickyScroll = chatScroll.stickyScroll
    chatScroll.stickyScroll = false

    let anchorId: string | null = null
    let anchorY: number | null = null
    if (direction === "newer" && target.length > 0) {
      anchorId = timelineItemId(target[0]!)
      const anchor = chatScroll.content.findDescendantById(anchorId)
      anchorY = anchor?.screenY ?? null
    }

    setHistoryTimeline(target)
    refreshScrollGeometry(renderer, chatScroll)

    if (anchorId && anchorY !== null) {
      const anchor = chatScroll.content.findDescendantById(anchorId)
      if (anchor) chatScroll.scrollTop += layoutScreenY(anchor) - anchorY
    }

    chatScroll.stickyScroll = stickyScroll
    chatScroll.scrollTop = chatScroll.scrollTop
    pendingTimelineTrim = null
    renderer.requestRender()
  }

  const restoreTimelineBoundary = async (direction: "older" | "newer") => {
    if (pagingTimeline() || !chatScroll) return
    if (direction === "older" && !hasOlderTimeline()) return
    if (direction === "newer" && !hasNewerTimeline()) return

    const current = historyTimeline()
    if (current.length === 0) return
    const anchorItem = direction === "older" ? current[0]! : current[current.length - 1]!
    const anchorId = timelineItemId(anchorItem)
    const before = chatScroll.content.findDescendantById(anchorId)
    const beforeY = before?.screenY
    const nextOffset = direction === "older"
      ? timelineOffset() + HarnessRuntime.residentStep
      : Math.max(0, timelineOffset() - HarnessRuntime.residentStep)

    setPagingTimeline(true)
    try {
      const window = await props.harness.loadTimelineWindow(nextOffset)
      if (window.items.length === 0) {
        setPagingTimeline(false)
        return
      }
      const stickyScroll = chatScroll.stickyScroll
      chatScroll.stickyScroll = false
      const committedItems = reuseResidentOverlap(current, window.items)
      const union = mergeTransitionWindows(current, committedItems, direction)
      setHistoryTimeline(union)
      refreshScrollGeometry(renderer, chatScroll)

      // Commit 1 is calculated synchronously but not painted. Anchor correction
      // therefore happens in the same JS turn as the union mount, equivalent to
      // browser useLayoutEffect rather than renderer.idle()/setTimeout.
      if (beforeY !== undefined) {
        const unionAnchor = chatScroll.content.findDescendantById(anchorId)
        if (unionAnchor) chatScroll.scrollTop += layoutScreenY(unionAnchor) - beforeY
      }

      setTimelineOffset(window.offset)
      setHasOlderTimeline(window.hasOlder)
      setHasNewerTimeline(window.hasNewer)
      pendingTimelineTrim = { target: committedItems, direction }
      chatScroll.stickyScroll = stickyScroll
      chatScroll.scrollTop = chatScroll.scrollTop
      renderer.requestRender()
      setPagingTimeline(false)
      return
    } catch (error) {
      reportError(error)
    }
    setPagingTimeline(false)
  }

  const inspectScrollBoundary = (direction: "older" | "newer" | null) => {
    if (!chatScroll || pagingTimeline()) return
    trimTimelineBufferIfSafe()
    if (direction === "older" && chatScroll.scrollTop <= 0 && hasOlderTimeline()) {
      void restoreTimelineBoundary("older")
      return
    }
    if (direction === "newer" && hasNewerTimeline()) {
      const history = historyTimeline()
      const tail = history[history.length - 1]
      if (!tail) return
      const renderable = chatScroll.content.findDescendantById(timelineItemId(tail))
      const viewportBottom = chatScroll.viewport.screenY + chatScroll.viewport.height
      if (renderable && renderable.screenY + renderable.height <= viewportBottom) {
        void restoreTimelineBoundary("newer")
      }
    }
  }

  const applyLivePatches = (patches: LiveTimelinePatch[]) => {
    for (const patch of patches) {
      if (patch.kind === "reset") {
        liveTimeline.items.splice(0, liveTimeline.items.length)
      } else if (patch.kind === "insert") {
        liveTimeline.items.splice(patch.index, 0, patch.item)
      } else if (patch.kind === "update") {
        liveTimeline.items[patch.index] = patch.item
      } else if (patch.kind === "remove") {
        liveTimeline.items.splice(patch.index, 1)
      }
    }
  }

  const flushLivePatchesNow = () => {
    if (livePublishTimer !== undefined) {
      clearTimeout(livePublishTimer)
      livePublishTimer = undefined
    }
    livePublishPending = false
    applyLivePatches(liveReducer.drainPatches())
  }

  const flushLivePatchesFrame = () => {
    if (livePublishTimer === undefined) {
      applyLivePatches(liveReducer.drainPatches())
      livePublishTimer = setTimeout(function flushFrame() {
        livePublishTimer = undefined
        if (!livePublishPending) return
        livePublishPending = false
        applyLivePatches(liveReducer.drainPatches())
        livePublishTimer = setTimeout(flushFrame, STREAM_VIEW_FRAME_MS)
      }, STREAM_VIEW_FRAME_MS)
      return
    }
    livePublishPending = true
  }

  const updateRuntimeEvent = (event: import("./runtime.js").RuntimeEvent) => {
    liveReducer.event(event)
    if (event.source === "provider" && event.type === "data") flushLivePatchesFrame()
    else flushLivePatchesNow()
  }

  const updateTool = (activity: ToolActivity) => {
    if (activity.status === "error") reportError(activity.rawError ?? activity.error ?? activity)
    liveReducer.tool(activity)
    flushLivePatchesNow()
  }

  const closePalette = () => {
    setPalette(null)
    textarea?.setText("")
    setValue("")
    setTimeout(() => textarea?.focus(), 0)
  }

  const configureIfReady = async (nextAccess = access(), nextModelId = modelId()) => {
    if (!nextAccess || !nextModelId) {
      setStatus(nextAccess ? "Choose a model with \\model" : "Choose workspace permission with \\permission")
      return
    }
    setConfiguring(true)
    setStatus("Updating configuration…")
    try {
      await props.harness.configure(nextAccess, nextModelId)
      setStatus("Ready")
      return true
    } catch (error) {
      reportError(error)
      setStatus("Setup failed")
      return false
    } finally {
      setConfiguring(false)
      setTimeout(() => textarea?.focus(), 0)
    }
  }

  const selectCommand = (_index: number, option: { value?: unknown } | null) => {
    if (!option || (option.value !== "permission" && option.value !== "model")) return
    textarea?.setText("")
    setValue("")
    setPalette(option.value)
    setTimeout(() => menu?.focus(), 0)
  }

  const selectPermission = async (_index: number, option: { value?: unknown } | null) => {
    if (running() || configuring()) return
    if (!option || typeof option.value !== "string") return
    const selected = option.value as ConversationAccess
    setPalette(null)
    if (!modelId()) {
      setAccess(selected)
      setStatus("Choose a model with \\model")
      setTimeout(() => textarea?.focus(), 0)
      return
    }
    if (await configureIfReady(selected, modelId())) setAccess(selected)
  }

  const selectModel = async (_index: number, option: { value?: unknown } | null) => {
    if (running() || configuring()) return
    if (!option || typeof option.value !== "string") return
    const selected = option.value
    setPalette(null)
    if (!access()) {
      setModelId(selected)
      setStatus("Choose workspace permission with \\permission")
      setTimeout(() => textarea?.focus(), 0)
      return
    }
    if (await configureIfReady(access(), selected) && props.harness.modelId) setModelId(props.harness.modelId)
  }

  const submit = async () => {
    if (running() || configuring()) return
    const text = textarea?.plainText.trim() ?? value().trim()
    if (!text) return

    if (text === "\\" || text === "\\help") {
      setPalette("commands")
      setTimeout(() => menu?.focus(), 0)
      return
    }
    if (text === "\\permission") {
      textarea?.setText("")
      setValue("")
      setPalette("permission")
      return
    }
    if (text === "\\model") {
      textarea?.setText("")
      setValue("")
      setPalette("model")
      return
    }
    if (!access() || !modelId()) {
      setStatus("Choose \\permission and \\model before sending")
      return
    }

    textarea?.setText("")
    setValue("")
    setPlaceholderIndex((index) => (index + 1) % PLACEHOLDERS.length)
    const liveId = `live:${crypto.randomUUID()}`
    liveReducer.beginTurn(liveId, text)
    flushLivePatchesNow()
    setRunning(true)
    try {
      await props.harness.runTurn(text, liveId, {
        event: updateRuntimeEvent,
        tool: updateTool,
        error: reportError,
      })
    } catch (error) {
      reportError(error)
      setStatus("Request failed")
    } finally {
      liveReducer.finishTurn()
      flushLivePatchesNow()
      setRunning(false)
      setTimeout(() => textarea?.focus(), 0)
    }
  }

  useKeyboard((event) => {
    if (event.ctrl && event.name === "c") {
      renderer.destroy()
      return
    }
    if (palette() !== null && event.name === "escape") {
      closePalette()
    }
  })

  onMount(() => {
    setTimeout(() => textarea?.focus(), 0)
  })

  onCleanup(() => {
    if (errorTimer !== undefined) clearTimeout(errorTimer)
    if (livePublishTimer !== undefined) clearTimeout(livePublishTimer)
  })

  return (
    <box
      width="100%"
      height="100%"
      flexDirection="column"
      alignItems="center"
      backgroundColor={theme.background}
      paddingLeft={2}
      paddingRight={2}
    >
      <Show when={activeError()}>
        {(error) => (
          <ErrorBanner
            error={error()}
            width={errorBannerWidth()}
            copied={errorCopied()}
            onCopy={() => { void copyActiveError() }}
          />
        )}
      </Show>

      <Show when={!chatMode()}>
        <box width="100%" height={idleTopHeight()} flexShrink={0} />
        <box width="100%" flexShrink={0} flexDirection="row" justifyContent="center">
          <box width={BRAND_LOGO_WIDTH} flexShrink={0}>
            <text fg={theme.text} wrapMode="none">{BRAND_LOGO}</text>
          </box>
        </box>
        <box width="100%" height={2} flexShrink={0} />
      </Show>

      <Show when={chatMode()}>
        <box width={chatWidth()} height={contentHeight()} minHeight={0} flexShrink={0} flexDirection="column" paddingTop={1}>
            <scrollbox
              ref={(value: ScrollBoxRenderable) => { chatScroll = value }}
              width="100%"
              flexGrow={1}
              minHeight={0}
              scrollY
              stickyScroll
              stickyStart="bottom"
              contentOptions={{ flexDirection: "column", width: "100%" }}
              onMouseScroll={(event) => {
                const direction = event.scroll?.direction === "up"
                  ? "older"
                  : event.scroll?.direction === "down" ? "newer" : null
                queueMicrotask(() => inspectScrollBoundary(direction))
              }}
            >
              <TimelineList items={historyTimeline()} first pending={false} />
              <LiveTimelineList items={liveTimeline.items} first={historyTimeline().length === 0} pending={running()} />
            </scrollbox>

            <box width="100%" height={1} flexShrink={0} />
        </box>
      </Show>

      <box width={composerWidth()} height={composerHeight()} flexShrink={0} flexDirection="column">
        <Show when={palette() !== null}>
          <box flexDirection="column" backgroundColor={theme.panel} paddingLeft={1} paddingRight={1} paddingBottom={1}>
            <text fg={theme.muted}>{palette() === "commands" ? "Commands" : palette() === "permission" ? "Workspace permission" : "Model"}</text>
            <select
              ref={(value: SelectRenderable) => { menu = value }}
              focused
              height={palette() === "model" ? Math.min(10, Math.max(4, modelOptions().length * 2)) : 7}
              options={palette() === "commands" ? commandOptions : palette() === "permission" ? permissionOptions : modelOptions()}
              backgroundColor={theme.panel}
              focusedBackgroundColor={theme.panel}
              textColor={theme.text}
              selectedTextColor={theme.text}
              selectedBackgroundColor={theme.panelFocus}
              descriptionColor={theme.muted}
              selectedDescriptionColor={theme.muted}
              onSelect={(index, option) => {
                if (palette() === "commands") selectCommand(index, option)
                else if (palette() === "permission") void selectPermission(index, option)
                else void selectModel(index, option)
              }}
            />
            <text fg={theme.subtle}>esc close</text>
          </box>
        </Show>

        <box width="100%" flexDirection="row">
          <box width={1} backgroundColor={theme.accent} />
          <box flexGrow={1} flexDirection="column" backgroundColor={theme.panel} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
            <textarea
              ref={(value: TextareaRenderable) => { textarea = value }}
              height={3}
              placeholder={PLACEHOLDERS[placeholderIndex()]}
              placeholderColor={theme.muted}
              textColor={theme.text}
              focusedTextColor={theme.text}
              backgroundColor={theme.panel}
              focusedBackgroundColor={theme.panelFocus}
              cursorColor={theme.text}
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "kpenter", action: "submit" },
                { name: "linefeed", action: "submit" },
              ]}
              onContentChange={() => {
                const next = textarea?.plainText ?? ""
                setValue(next)
                if (palette() === null && next.trim() === "\\") {
                  setPalette("commands")
                  setTimeout(() => menu?.focus(), 0)
                }
              }}
              onSubmit={submit}
              focused={!running() && !configuring() && palette() === null}
            />
            <box width="100%" flexDirection="row" justifyContent="space-between" paddingTop={1} gap={1}>
              <box flexDirection="row" gap={1}>
                <text fg={theme.accent}>Homegrowh Harness</text>
                <text fg={theme.subtle}>·</text>
                <text fg={theme.muted}>{workspacePath()}</text>
                <Show when={activeModelName()}>
                  {(model) => <><text fg={theme.subtle}>·</text><text fg={theme.muted}>{model()}</text></>}
                </Show>
              </box>
              <text fg={theme.muted}>{composerStatus()}</text>
            </box>
          </box>
        </box>
      </box>

      <Show when={!chatMode()}>
        <box width="100%" height={idleBottomHeight()} flexShrink={0} />
      </Show>

    </box>
  )
}
