import { useEffect, useLayoutEffect, useRef, useState, type UIEvent, type WheelEvent } from "react"
import type { ChatPageDirection, ChatPageResponse, ChatRenderBufferChange, ChatRenderItem, ChatRequestBuffer, ChatRenderBuffer, ErrorBannerApi } from "./types.js"

type ScrollAnchor = { id: string; offset: number; scrollTop: number }
type ScrollIntent = { kind: "bottom" } | { kind: "anchor"; anchor: ScrollAnchor } | { kind: "offset"; scrollTop: number }
export type ChatScrollOptions = { renderBuffer: ChatRenderBuffer; requestBuffer?: ChatRequestBuffer }

/** Renderer scroll state; symmetric to TUI scroll_controller, with DOM geometry. */
export function useChatScrollController(options: ChatScrollOptions, banner: ErrorBannerApi) {
  const [rows, setRows] = useState<readonly ChatRenderItem[]>(() => options.renderBuffer.snapshot())
  const [hasOlder, setHasOlder] = useState(true)
  const [hasNewer, setHasNewer] = useState(false)
  const pending = useRef<{ older: number | null; newer: number | null }>({ older: null, newer: null })
  const pageSettled = useRef<{ older: number | null; newer: number | null }>({ older: null, newer: null })
  const nextPageId = useRef(1)
  const scroll = useRef<HTMLDivElement>(null)
  const pinnedToBottom = useRef(true)
  const intent = useRef<ScrollIntent | null>({ kind: "bottom" })
  const idByObject = useRef(new WeakMap<object, string>())
  const nextRowId = useRef(1)

  const renderRowId = (item: ChatRenderItem): string => {
    if (item.id) return item.id
    let id = idByObject.current.get(item)
    if (!id) { id = "ui-row-" + nextRowId.current++; idByObject.current.set(item, id) }
    return id
  }
  const atBottom = (node: HTMLDivElement) => node.scrollHeight - node.scrollTop - node.clientHeight <= 1
  const capture = (): ScrollAnchor | null => {
    const node = scroll.current
    if (!node) return null
    const viewport = node.getBoundingClientRect()
    const visible = Array.from(node.querySelectorAll<HTMLElement>(".transcript-row[data-row-id]"))
      .find((el) => { const rect = el.getBoundingClientRect(); return rect.bottom > viewport.top && rect.top < viewport.bottom })
    return visible ? { id: visible.dataset.rowId ?? "", offset: visible.getBoundingClientRect().top - viewport.top,
      scrollTop: node.scrollTop } : null
  }
  const trimmedStartHeight = (change: ChatRenderBufferChange) => {
    const count = change.type === "trim_start" ? change.count
      : change.type === "batch" ? change.mutations.reduce((total, mutation) =>
        total + (mutation.type === "trim_start" ? mutation.count : 0), 0) : 0
    const children = scroll.current?.querySelectorAll<HTMLElement>(".transcript-row[data-row-id]")
    if (!children) return 0
    let height = 0
    for (let index = 0; index < Math.min(count, children.length); index++) height += children[index]!.getBoundingClientRect().height
    return height
  }
  const settle = (direction: ChatPageDirection, response?: ChatPageResponse) => {
    if (!response || pending.current[direction] !== response.requestId) return
    // React commits the new DOM after this callback returns. Keep the request
    // pending until layout restoration, otherwise queued scroll events at the
    // old boundary can request the next page before anchor compensation.
    pageSettled.current[direction] = response.requestId
    if (direction === "older") setHasOlder(response.hasMore)
    else setHasNewer(response.hasMore)
    if (response.hasOlder !== undefined) setHasOlder(response.hasOlder)
    if (response.hasNewer !== undefined) setHasNewer(response.hasNewer)
  }
  useEffect(() => {
    setRows(options.renderBuffer.snapshot())
    const unsubscribe = options.renderBuffer.subscribe((change: ChatRenderBufferChange) => {
      if (change.type === "error_banner") {
        banner.show(change.item.summary, change.item.raw, change.item.status)
        return
      }
      const direction: ChatPageDirection | undefined = change.type === "batch" ? change.direction
        : change.type === "prepend" && change.response ? "older"
        : change.type === "append" && change.response ? "newer" : undefined
      const node = scroll.current
      // Host/TUI paging never treats reaching the end of a loaded page as
      // reaching the end of the conversation. Preserve the visible row even
      // when the scrollbar was at the bottom of that page.
      const keepBottom = !direction && (node ? atBottom(node) : pinnedToBottom.current)
      const anchor = capture()
      intent.current = keepBottom ? { kind: "bottom" }
        : anchor ? { kind: "anchor", anchor }
        : node ? { kind: "offset", scrollTop: Math.max(0, node.scrollTop - (direction === "newer" ? trimmedStartHeight(change) : 0)) }
        : null
      if (direction) pinnedToBottom.current = false
      if (direction) settle(direction, (change.type === "batch" || change.type === "append" || change.type === "prepend") ? change.response : undefined)
      else if (change.type === "batch") setHasNewer(false)
      setRows(options.renderBuffer.snapshot())
    })
    return unsubscribe
  }, [options.renderBuffer, banner])
  useLayoutEffect(() => {
    const node = scroll.current
    const pendingIntent = intent.current
    if (!node) return
    if (pendingIntent) {
      intent.current = null
      if (pendingIntent.kind === "bottom") node.scrollTop = node.scrollHeight
      else if (pendingIntent.kind === "offset") node.scrollTop = pendingIntent.scrollTop
      else {
        const { anchor } = pendingIntent
        const target = Array.from(node.querySelectorAll<HTMLElement>(".transcript-row[data-row-id]"))
          .find((el) => el.dataset.rowId === anchor.id)
        if (target) {
          const delta = target.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset
          node.scrollTop += delta
        } else node.scrollTop = anchor.scrollTop
      }
    }
    for (const direction of ["older", "newer"] as const) {
      if (pending.current[direction] === pageSettled.current[direction]) {
        pending.current[direction] = null
        pageSettled.current[direction] = null
      }
    }
    pinnedToBottom.current = atBottom(node) && !hasNewer
  }, [rows])
  const requestPage = (direction: ChatPageDirection) => {
    if (!options.requestBuffer || pending.current[direction] !== null) return
    if (direction === "older" && !hasOlder || direction === "newer" && !hasNewer) return
    const requestId = nextPageId.current++
    pending.current[direction] = requestId
    options.requestBuffer.push({ type: "page", direction, requestId })
  }
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    pinnedToBottom.current = distance <= 1 && !hasNewer
    if (node.scrollTop <= 1) requestPage("older")
    if (distance <= 1) requestPage("newer")
  }
  // A wheel event at an already-reached boundary does not generate onScroll.
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    const node = event.currentTarget
    if (event.deltaY < 0 && node.scrollTop <= 1) requestPage("older")
    if (event.deltaY > 0 && atBottom(node)) requestPage("newer")
  }
  const pageUp = (): boolean => {
    const node = scroll.current
    if (!node) return false
    node.scrollTop = Math.max(0, node.scrollTop - node.clientHeight + 24)
    pinnedToBottom.current = false
    if (node.scrollTop <= 1) requestPage("older")
    return true
  }
  const pageDown = (): boolean => {
    const node = scroll.current
    if (!node) return false
    node.scrollTop = Math.min(node.scrollHeight, node.scrollTop + node.clientHeight - 24)
    pinnedToBottom.current = atBottom(node) && !hasNewer
    if (atBottom(node)) requestPage("newer")
    return true
  }
  return {
    rows, scroll, hasOlder, hasNewer, renderRowId, onScroll, onWheel, pageUp, pageDown, requestPage,
    pinToBottom() { pinnedToBottom.current = true; intent.current = { kind: "bottom" } },
  }
}
