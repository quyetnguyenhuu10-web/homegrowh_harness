import type { MouseEvent, Renderable, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createSignal, onCleanup, onMount } from "solid-js"
import type { ChatPageDirection, ChatRenderBuffer, ChatRenderBufferChange, ChatRenderBufferMutation, ChatRenderItem, ChatRequestBuffer } from "./types.js"


/** Interprets page mutations without observing viewport or owning pagination state. */
function batchMutation(
  change: ChatRenderBufferChange,
  type: ChatRenderBufferMutation["type"],
): ChatRenderBufferMutation | undefined {
  if (change.type !== "batch") return undefined
  return change.mutations.find((mutation) => mutation.type === type)
}

function prependItems(change: ChatRenderBufferChange): readonly ChatRenderItem[] {
  if (change.type === "prepend") return change.items
  const mutation = batchMutation(change, "prepend")
  return mutation?.type === "prepend" ? mutation.items : []
}

function trimStartCount(change: ChatRenderBufferChange): number {
  if (change.type === "trim_start") return change.count
  const mutation = batchMutation(change, "trim_start")
  return mutation?.type === "trim_start" ? mutation.count : 0
}

function pageDirection(change: ChatRenderBufferChange): ChatPageDirection | null {
  if (change.type === "batch") return change.direction ?? null
  if (change.type === "prepend" && change.response !== undefined) return "older"
  if (change.type === "append" && change.response !== undefined) return "newer"
  return null
}

function scrollMaxTop(scroll: ScrollBoxRenderable | undefined): number {
  if (scroll === undefined) return 0
  const contentHeight = scroll.content.getLayout().height
  const viewportHeight = scroll.viewport.getLayout().height
  return Number.isFinite(contentHeight) && Number.isFinite(viewportHeight)
    ? Math.max(0, contentHeight - viewportHeight) : 0
}

function atBottom(scroll: ScrollBoxRenderable | undefined): boolean {
  if (scroll === undefined) return true
  const max = scrollMaxTop(scroll)
  return max - scroll.scrollTop <= 1
}

function atTop(scroll: ScrollBoxRenderable | undefined): boolean {
  return scroll !== undefined && scroll.scrollTop <= 0
}

function hasVerticalOverflow(scroll: ScrollBoxRenderable | undefined): boolean {
  if (scroll === undefined) return false
  return scrollMaxTop(scroll) > 0
}

function atScrollableTop(scroll: ScrollBoxRenderable | undefined): boolean {
  return hasVerticalOverflow(scroll) && atTop(scroll)
}

function atScrollableBottom(scroll: ScrollBoxRenderable | undefined): boolean {
  return hasVerticalOverflow(scroll) && atBottom(scroll)
}

function scrollBottom(scroll: ScrollBoxRenderable | undefined): void {
  if (scroll === undefined) return
  scroll.scrollTop = scrollMaxTop(scroll)
}

export type ChatScrollOptions = {
  renderBuffer: ChatRenderBuffer
  requestBuffer?: ChatRequestBuffer
}

/** Owns transcript viewport geometry, paging and scroll position preservation. */
export function createChatScrollController(options: ChatScrollOptions) {
  const renderer = useRenderer()
  const [renderItems, setRenderItems] = createSignal<readonly ChatRenderItem[]>([
    ...options.renderBuffer.snapshot(),
  ])

  let scroll: ScrollBoxRenderable | undefined
  let pinnedToBottom = true
  let nextRequestId = 1
  let olderPending: number | null = null
  let newerPending: number | null = null
  let hasOlder = true
  const [hasNewer, setHasNewer] = createSignal(false)
  let layoutRoot: { requestRender(): void } | undefined
  let nextRenderId = 1
  const renderIds = new WeakMap<object, string>()

  const renderRowId = (item: ChatRenderItem) => {
    if (item.id !== undefined) return `chat-row-${item.id}`
    const existing = renderIds.get(item)
    if (existing !== undefined) return existing
    const created = `chat-row-auto-${nextRenderId++}`
    renderIds.set(item, created)
    return created
  }

  const syncScrollGeometryFromLayout = () => {
    if (scroll === undefined) return
    const contentLayout = scroll.content.getLayout()
    const viewportLayout = scroll.viewport.getLayout()
    if (!Number.isFinite(contentLayout.height) || !Number.isFinite(viewportLayout.height)) return
    scroll.verticalScrollBar.scrollSize = Math.max(0, contentLayout.height)
    scroll.verticalScrollBar.viewportSize = Math.max(0, viewportLayout.height)
  }

  const forceLayout = () => {
    layoutRoot?.requestRender()
    syncScrollGeometryFromLayout()
  }

  type ScrollAnchor = { id: string; offset: number }
  type ScrollIntent =
    | { kind: "bottom" }
    | { kind: "anchor"; anchor: ScrollAnchor; fallbackTop: number }
    | { kind: "position"; top: number }

  let pendingScrollIntent: ScrollIntent | null = { kind: "bottom" }
  let scrollIntentTimer: ReturnType<typeof setTimeout> | null = null

  const captureScrollAnchor = (): ScrollAnchor | null => {
    if (scroll === undefined) return null
    const viewportTop = scroll.viewport.y
    const viewportBottom = viewportTop + scroll.viewport.height
    const child = scroll.getChildren().find((entry) => {
      if (!entry.id?.startsWith("chat-row-")) return false
      return entry.y + entry.height > viewportTop && entry.y < viewportBottom
    })
    return child === undefined
      ? null
      : { id: child.id, offset: child.y - viewportTop }
  }

  const restoreScrollAnchor = (anchor: ScrollAnchor): boolean => {
    if (scroll === undefined) return false
    const retained = scroll.getChildren().find((entry) => entry.id === anchor.id)
    if (retained === undefined) return false
    const delta = retained.y - scroll.viewport.y - anchor.offset
    scroll.scrollTop = Math.max(0, Math.min(scrollMaxTop(scroll), scroll.scrollTop + delta))
    return true
  }

  const applyPendingScrollIntent = () => {
    if (scroll === undefined || pendingScrollIntent === null) return
    if (pendingScrollIntent.kind === "bottom") {
      scrollBottom(scroll)
      pendingScrollIntent = null
      pinnedToBottom = true
      return
    }
    if (pendingScrollIntent.kind === "position") {
      // Native scene geometry is asynchronous in OpenTUI 0.6: restoring a
      // manual scroll here (before the first painted frame) would clamp it
      // against an empty content tree. The frame listener below owns it.
      return
    }
    if (restoreScrollAnchor(pendingScrollIntent.anchor)) {
      pendingScrollIntent = null
      pinnedToBottom = atBottom(scroll)
      return
    }
    scroll.scrollTop = Math.max(0, Math.min(scrollMaxTop(scroll), pendingScrollIntent.fallbackTop))
    pendingScrollIntent = null
    pinnedToBottom = atBottom(scroll)
  }

  const schedulePendingScrollIntent = () => {
    if (scrollIntentTimer !== null) return
    scrollIntentTimer = setTimeout(() => {
      scrollIntentTimer = null
      forceLayout()
      applyPendingScrollIntent()
    }, 0)
  }

  const renderedHeight = (count: number, fromStart: boolean): number => {
    if (scroll === undefined || count <= 0) return 0
    const children = scroll.getChildren()
    const selected = fromStart ? children.slice(0, count) : children.slice(Math.max(0, children.length - count))
    return selected.reduce((height, child) => {
      const measured = child.getLayout().height
      return height + (Number.isFinite(measured) ? measured : 0)
    }, 0)
  }

  const settlePageRequest = (change: ChatRenderBufferChange) => {
    if (change.type === "batch") {
      const response = change.response
      const direction = change.direction
      if (response === undefined || direction === undefined) return
      if (direction === "older" && olderPending === response.requestId) {
        olderPending = null
        hasOlder = response.hasMore
      }
      if (direction === "newer" && newerPending === response.requestId) {
        newerPending = null
        setHasNewer(response.hasMore)
      }
      if (response.hasOlder !== undefined) hasOlder = response.hasOlder
      if (response.hasNewer !== undefined) setHasNewer(response.hasNewer)
      return
    }
    if (change.type !== "prepend" && change.type !== "append") return
    const response = change.response
    if (response === undefined) return

    if (change.type === "prepend" && olderPending === response.requestId) {
      olderPending = null
      hasOlder = response.hasMore
    }
    if (change.type === "append" && newerPending === response.requestId) {
      newerPending = null
      setHasNewer(response.hasMore)
    }
    if (response.hasOlder !== undefined) hasOlder = response.hasOlder
    if (response.hasNewer !== undefined) setHasNewer(response.hasNewer)
  }

  const requestPage = (direction: ChatPageDirection) => {
    if (options.requestBuffer === undefined) return
    if (direction === "older") {
      if (!hasOlder || olderPending !== null) return
      const requestId = nextRequestId++
      olderPending = requestId
      options.requestBuffer.push({ type: "page", requestId, direction })
      return
    }

    if (!hasNewer() || newerPending !== null) return
    const requestId = nextRequestId++
    newerPending = requestId
    options.requestBuffer.push({ type: "page", requestId, direction })
  }

  const refresh = (change: ChatRenderBufferChange) => {
    if (change.type === "error_banner") return
    const pagingDirection = pageDirection(change)
    if (pagingDirection === null && change.type === "batch") {
      setHasNewer(false)
    }
    const keepPinned = pagingDirection === null && atBottom(scroll)
    // OpenTUI 0.6 native sticky-scroll otherwise resets a manually selected
    // viewport when a destructive latest-page replacement briefly clears the
    // content tree. Let our explicit scroll intent own this transition.
    if (scroll !== undefined && pagingDirection === null)
      scroll.stickyScroll = keepPinned
    const anchor = pagingDirection === null && !keepPinned ? captureScrollAnchor() : null
    const oldTop = scroll?.scrollTop ?? 0
    const removedStartHeight = renderedHeight(trimStartCount(change), true)

    const destructiveReplace = change.type === "clear"
      || (change.type === "batch" && change.mutations.some((mutation) => mutation.type === "clear"))
    const structuralEdit = change.type === "batch"
      && change.mutations.some((mutation) => mutation.type === "splice")
    if (pagingDirection === null) {
      pendingScrollIntent = keepPinned
        ? { kind: "bottom" }
        : destructiveReplace ? { kind: "position", top: oldTop }
        : anchor === null ? null : { kind: "anchor", anchor, fallbackTop: oldTop }
    }

    setRenderItems([...options.renderBuffer.snapshot()])
    if (pagingDirection === null && pendingScrollIntent !== null) {
      schedulePendingScrollIntent()
    }

    // Paging and destructive replacement need immediate geometry for scroll
    // compensation. Ordinary live/latest diffs (append/update/trim) use the
    // deferred scroll intent above and never force Yoga layout synchronously.
    if (pagingDirection !== null || destructiveReplace || structuralEdit) forceLayout()

    if (scroll !== undefined) {
      if (pagingDirection === "older") {
        const added = prependItems(change)
        let addedHeight = 0
        for (const item of added) {
          const child = scroll.getChildren().find((entry) => entry.id === renderRowId(item))
          if (child !== undefined) {
            const measured = child.getLayout().height
            addedHeight += Number.isFinite(measured) ? measured : 0
          }
        }
        const max = Math.max(0, scroll.scrollHeight - scroll.viewport.height)
        scroll.scrollTop = Math.max(0, Math.min(max, oldTop + addedHeight))
      } else if (pagingDirection === "newer") {
        const max = Math.max(0, scroll.scrollHeight - scroll.viewport.height)
        scroll.scrollTop = Math.max(0, Math.min(max, oldTop - removedStartHeight))
      } else if (!keepPinned) {
        if (anchor === null) {
          const added = prependItems(change)
          let addedHeight = 0
          for (const item of added) {
            const child = scroll.getChildren().find((entry) => entry.id === renderRowId(item))
            if (child !== undefined) {
              const measured = child.getLayout().height
              addedHeight += Number.isFinite(measured) ? measured : 0
            }
          }
          scroll.scrollTop = Math.max(0, Math.min(scrollMaxTop(scroll), oldTop + addedHeight - removedStartHeight))
        }
      }
      pinnedToBottom = atBottom(scroll)
    }

    settlePageRequest(change)
  }

  const unsubscribe = options.renderBuffer.subscribe(refresh)
  const onFrame = () => {
    const intent = pendingScrollIntent
    if (intent?.kind !== "position" || scroll === undefined) return
    const max = scrollMaxTop(scroll)
    scroll.scrollTop = Math.min(max, intent.top)
    // Keep waiting if the native scene is still between the clear and
    // replacement frames; the requested content has not acquired its height.
    if (max < intent.top) return
    pendingScrollIntent = null
    pinnedToBottom = atBottom(scroll)
  }
  renderer.on("frame", onFrame)
  onCleanup(() => {
    renderer.off("frame", onFrame)
    unsubscribe()
    if (scrollIntentTimer !== null) clearTimeout(scrollIntentTimer)
  })

  onMount(() => {
    if (scroll !== undefined) {
      let root: Renderable = scroll
      while (root.parent !== null) root = root.parent
      if ("requestRender" in root && typeof root.requestRender === "function") layoutRoot = root
      schedulePendingScrollIntent()
    }
  })

  const pageUp = (): boolean => {
    if (scroll === undefined) return false
    const amount = Math.max(1, scroll.viewport.height - 1)
    scroll.scrollTop = Math.max(0, scroll.scrollTop - amount)
    pinnedToBottom = false
    queueMicrotask(() => {
      if (atScrollableTop(scroll)) requestPage("older")
    })
    return true
  }

  const pageDown = (): boolean => {
    if (scroll === undefined) return false
    const amount = Math.max(1, scroll.viewport.height - 1)
    const max = Math.max(0, scroll.scrollHeight - scroll.viewport.height)
    scroll.scrollTop = Math.min(max, scroll.scrollTop + amount)
    pinnedToBottom = atBottom(scroll)
    queueMicrotask(() => {
      if (atScrollableBottom(scroll)) requestPage("newer")
    })
    return true
  }

  const onMouseScroll = (event: MouseEvent): void => {
    const direction = event.scroll?.direction
    queueMicrotask(() => {
      pinnedToBottom = atBottom(scroll)
      if (direction === "up" && atScrollableTop(scroll)) requestPage("older")
      if (direction === "down" && atScrollableBottom(scroll)) requestPage("newer")
    })
  }

  const onSizeChange = (value: ScrollBoxRenderable): void => {
    if (pendingScrollIntent === null && pinnedToBottom) scrollBottom(value)
  }

  return {
    renderItems,
    hasNewer,
    renderRowId,
    setScroll(value: ScrollBoxRenderable) { scroll = value },
    onMouseScroll,
    onSizeChange,
    pageUp,
    pageDown,
    pinToBottom() { pinnedToBottom = true },
  }
}
