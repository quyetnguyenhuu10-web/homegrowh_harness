import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type UIEvent, type WheelEvent } from "react"
import type { ChatPageDirection, ChatPageResponse, ChatRenderBufferChange, ChatRenderItem, ChatRequestBuffer, ChatRenderBuffer, ErrorBannerApi } from "./types.js"
import { createMonotonicHeight } from "./monotonic_height.js"
import { createTranscriptLayout, type TranscriptLayout } from "./transcript_layout.js"
import { attachInstantWheelScroll, pageApproachDistance } from "./wheel_scroll.js"
import { createPageBoundaryLatch } from "./page_boundary_latch.js"
import { capturePageAnchor, pageAnchorTarget, createScrollCorrectionTracker, type PageAnchor } from "./page_anchor.js"

type ScrollAnchor = { id: string; offset: number; scrollTop: number }
type ScrollIntent = { kind: "bottom" } | { kind: "anchor"; anchor: ScrollAnchor }
  | { kind: "page"; anchor: PageAnchor | null } | { kind: "offset"; scrollTop: number }
export type ChatScrollOptions = {
  renderBuffer: ChatRenderBuffer
  requestBuffer?: ChatRequestBuffer
  scrollMode?: "tui"
  monotonicMinHeight?: boolean
}

/** Renderer scroll state; symmetric to TUI scroll_controller, with DOM geometry. */
export function useChatScrollController(options: ChatScrollOptions, banner: ErrorBannerApi) {
  const [rows, setRows] = useState<readonly ChatRenderItem[]>(() => options.renderBuffer.snapshot())
  const [hasOlder, setHasOlder] = useState(true)
  const [hasNewer, setHasNewer] = useState(false)
  const newer = useRef(false)
  const pending = useRef<{ older: number | null; newer: number | null }>({ older: null, newer: null })
  const pageSettled = useRef<{ older: number | null; newer: number | null }>({ older: null, newer: null })
  // Exactly one request per mounted page boundary. Wheel, scroll and PageUp /
  // PageDown may all observe the same edge before an async page arrives.
  const [boundaryLatch] = useState(createPageBoundaryLatch)
  const [scrollCorrection] = useState(createScrollCorrectionTracker)
  const pageAnchor = useRef<PageAnchor | null>(null)
  const resetHeightFloor = useRef(false)
  const nextPageId = useRef(1)
  const scroll = useRef<HTMLDivElement>(null)
  const pinnedToBottom = useRef(true)
  const previousScrollTop = useRef(0)
  const localSendToBottom = useRef(false)
  const intent = useRef<ScrollIntent | null>({ kind: "bottom" })
  const idByObject = useRef(new WeakMap<object, string>())
  const nextRowId = useRef(1)
  const heightFloor = useRef<ReturnType<typeof createMonotonicHeight> | null>(null)
  const restingAnchor = useRef<ScrollAnchor | null>(null)
  const layout = useRef<TranscriptLayout | null>(null)
  const measuredRows = useRef<readonly ChatRenderItem[]>([])
  const disclosureLayout = useRef(false)
  const disclosureFrame = useRef(0)
  const disclosureTop = useRef(0)
  useEffect(() => () => { if (disclosureFrame.current) cancelAnimationFrame(disclosureFrame.current) }, [])

  const renderRowId = (item: ChatRenderItem): string => {
    if (item.id) return item.id
    if ((item.type === "reply" || item.type === "thinking") && item.tokenStream)
      return `token-stream:${item.tokenStream.ownerId}`
    let id = idByObject.current.get(item)
    if (!id) { id = "ui-row-" + nextRowId.current++; idByObject.current.set(item, id) }
    return id
  }
  const atBottom = (node: HTMLDivElement) => (layout.current?.viewportSize.maximum ?? 0) - node.scrollTop <= 1
  const refreshBottomFade = (node: HTMLDivElement) => {
    // Reuse cached viewport geometry: wheel and scroll handlers must not read layout.
    const value = String((layout.current?.viewportSize.maximum ?? 0) - node.scrollTop > 1)
    // Rewriting the same masked-viewport attribute on every wheel tick can
    // invalidate style/paint around the animated status text. Only actual
    // edge transitions need a DOM mutation; scrolling itself changes no style.
    if (node.dataset.shadowBottom !== value) node.dataset.shadowBottom = value
  }
  const capture = (): ScrollAnchor | null => {
    const node = scroll.current
    if (!node) return null
    const anchor = layout.current?.geometry.anchor(node.scrollTop)
    return anchor ? { ...anchor, scrollTop: node.scrollTop } : null
  }
  const capturePage = (): PageAnchor | null => {
    const node = scroll.current
    if (!node) return null
    const viewportTop = node.getBoundingClientRect().top + node.clientTop
    const boxes = Array.from(node.querySelectorAll<HTMLElement>(".transcript-inner > .transcript-row[data-row-id]"), row => {
      const box = row.getBoundingClientRect()
      return { id: row.dataset.rowId ?? "", top: box.top - viewportTop, bottom: box.bottom - viewportTop }
    })
    return capturePageAnchor(boxes, node.clientHeight, node.scrollTop)
  }
  const restorePage = (node: HTMLDivElement, anchor: PageAnchor | null) => {
    if (!anchor) return
    const viewportTop = node.getBoundingClientRect().top + node.clientTop
    const target = pageAnchorTarget(anchor, id => {
      const row = layout.current?.element(id)
      return row ? row.getBoundingClientRect().top - viewportTop : undefined
    }, node.scrollTop, layout.current?.viewportSize.maximum ?? 0)
    if (target === null) return
    const before = node.scrollTop
    if (Math.abs(target - before) > 0.5) node.scrollTop = target
    // Include a native clamp caused by trim_end. A no-op must NOT arm an
    // 'ignore next scroll' flag that would swallow subsequent real input.
    if (Math.abs(node.scrollTop - before) > 0.5 || Math.abs(node.scrollTop - anchor.scrollTop) > 0.5)
      scrollCorrection.record(node.scrollTop)
  }
  const restoreAnchor = (node: HTMLDivElement, anchor: ScrollAnchor, structural = false) => {
    const top = layout.current?.geometry.top(anchor.id)
    if (top === undefined) {
      if (structural) node.scrollTop = anchor.scrollTop
      return
    }
    // A growing tail has not moved the visible anchor. Reassigning the same
    // scrollTop still interrupts Chromium's native wheel/trackpad animation.
    const moved = Math.abs(top - anchor.scrollTop - anchor.offset) > 0.000001
    if (structural || moved) {
      const target = top - anchor.offset
      if (Math.abs(node.scrollTop - target) > 0.000001) node.scrollTop = target
    }
  }
  const settle = (direction: ChatPageDirection, response?: ChatPageResponse) => {
    if (!response || pending.current[direction] !== response.requestId) return
    // React commits the new DOM after this callback returns. Keep the request
    // pending until layout restoration, otherwise queued scroll events at the
    // old boundary can request the next page before anchor compensation.
    pageSettled.current[direction] = response.requestId
    if (response.rejected) { boundaryLatch.rejected(direction); return }
    if (direction === "older") setHasOlder(response.hasMore)
    else { setHasNewer(response.hasMore); newer.current = response.hasMore }
    if (response.hasOlder !== undefined) setHasOlder(response.hasOlder)
    if (response.hasNewer !== undefined) { setHasNewer(response.hasNewer); newer.current = response.hasNewer }
  }
  const resized = useRef<() => void>(() => {})
  resized.current = () => {
    const node = scroll.current, measured = layout.current
    if (!node || !measured) return
    if (options.scrollMode === "tui" && intent.current === null) {
      if (!newer.current && pinnedToBottom.current) {
        if (!atBottom(node)) node.scrollTop = measured.viewportSize.scrollHeight
      } else if (pageAnchor.current) {
        // Late ResizeObserver measurements must not undo the DOM-corrected
        // anchor while the newly loaded page is settling.
        restorePage(node, pageAnchor.current)
      } else if (restingAnchor.current) restoreAnchor(node, restingAnchor.current)
      if (!newer.current && atBottom(node)) pinnedToBottom.current = true
      previousScrollTop.current = node.scrollTop
      restingAnchor.current = pinnedToBottom.current ? null : capture()
    }
    refreshBottomFade(node)
  }
  useLayoutEffect(() => {
    const node = scroll.current, inner = node?.querySelector<HTMLElement>(".transcript-inner")
    if (!node || !inner) return undefined
    const measured = createTranscriptLayout(node, inner, () => resized.current())
    // Geometry caches viewport metrics; the wheel path must not read layout.
    const detachWheel = attachInstantWheelScroll(node, () => measured.viewportSize)
    layout.current = measured
    measuredRows.current = [] // A remounted effect owns a new, initially empty index.
    return () => { detachWheel(); measured.dispose(); layout.current = null }
  }, [])
  useEffect(() => {
    setRows(options.renderBuffer.snapshot())
    let frame = 0
    const commit = (change?: ChatRenderBufferChange) => {
      const direction: ChatPageDirection | undefined = change?.type === "batch" ? change.direction
        : change?.type === "prepend" && change.response ? "older"
        : change?.type === "append" && change.response ? "newer" : undefined
      const node = scroll.current
      // Host/TUI paging never treats reaching the end of a loaded page as
      // reaching the end of the conversation. Preserve the visible row even
      // when the scrollbar was at the bottom of that page.
      const localSend = localSendToBottom.current
      const keepBottom = !direction && (localSend || !newer.current && pinnedToBottom.current)
      localSendToBottom.current = false
      const anchor = keepBottom || direction ? null : capture()
      const replacesWindow = direction !== undefined || change?.type === "clear"
        || change?.type === "trim_start" || change?.type === "trim_end"
        || change?.type === "batch" && change.mutations.some(mutation =>
          mutation.type === "clear" || mutation.type === "trim_start" || mutation.type === "trim_end")
      resetHeightFloor.current ||= replacesWindow
      if (direction) intent.current = { kind: "page", anchor: null }
      // React can batch a page with following live changes. Keep the page's
      // restoration intent until the DOM commits, unless a local Send wins.
      else if (localSend || intent.current?.kind !== "page") intent.current = keepBottom ? { kind: "bottom" }
        : anchor ? { kind: "anchor", anchor }
        : node ? { kind: "offset", scrollTop: node.scrollTop }
        : null
      if (direction) pinnedToBottom.current = false
      if (direction) settle(direction, (change?.type === "batch" || change?.type === "append" || change?.type === "prepend") ? change.response : undefined)
      setRows(options.renderBuffer.snapshot())
    }
    const unsubscribe = options.renderBuffer.subscribe((change: ChatRenderBufferChange) => {
      if (change.type === "error_banner") {
        banner.show(change.item.summary, change.item.raw, change.item.status)
        return
      }
      // The buffer accepts every token synchronously. Only painting retained
      // rows is coalesced; no timer, token loss, ID change or page-ACK delay.
      const contentOnly = change.type === "update" || change.type === "batch"
        && !change.direction && !change.response && change.mutations.every(mutation => mutation.type === "update")
      if (contentOnly) {
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; commit() })
      } else {
        if (frame) { cancelAnimationFrame(frame); frame = 0 }
        commit(change)
      }
    })
    return () => { unsubscribe(); if (frame) cancelAnimationFrame(frame) }
  }, [options.renderBuffer, banner])
  useLayoutEffect(() => {
    const node = scroll.current
    const pendingIntent = intent.current
    if (!node) return
    const previous = measuredRows.current
    const structural = previous.length !== rows.length || rows.some((row, index) => {
      const old = previous[index]
      return old !== row && (old.type !== row.type || renderRowId(old) !== renderRowId(row))
    })
    measuredRows.current = rows
    boundaryLatch.mounted(rows[0]?.id, rows.at(-1)?.id)
    if (resetHeightFloor.current) { heightFloor.current?.reset(); resetHeightFloor.current = false }
    if (structural) {
      const elements = Array.from(node.querySelectorAll<HTMLElement>(".transcript-inner > .transcript-row[data-row-id]"))
      layout.current?.sync(elements)
    }
    // Raising the layout floor may itself grow scrollHeight. Apply it before
    // restoring the explicit bottom/anchor intent, not after scrolling.
    heightFloor.current?.capture()
    // Retained token updates are measured by ResizeObserver before paint.
    // Measuring here as well would force layout before the token-height batch.
    if (heightFloor.current) layout.current?.measureViewport()
    if (pendingIntent) {
      intent.current = null
      if (pendingIntent.kind === "bottom") {
        if (!atBottom(node)) node.scrollTop = layout.current?.viewportSize.scrollHeight ?? 0
      }
      else if (pendingIntent.kind === "offset") node.scrollTop = pendingIntent.scrollTop
      else if (pendingIntent.kind === "page") restorePage(node, pendingIntent.anchor)
      else restoreAnchor(node, pendingIntent.anchor, structural)
      if (pendingIntent.kind === "page") pageAnchor.current = pendingIntent.anchor
      else if (structural) pageAnchor.current = null
    }
    for (const direction of ["older", "newer"] as const) {
      if (pending.current[direction] === pageSettled.current[direction]) {
        pending.current[direction] = null
        pageSettled.current[direction] = null
      }
    }
    pinnedToBottom.current = pendingIntent?.kind === "bottom" ? !newer.current : atBottom(node) && !newer.current
    previousScrollTop.current = node.scrollTop
    restingAnchor.current = pinnedToBottom.current ? null : capture()
    refreshBottomFade(node)
  }, [rows])
  useLayoutEffect(() => {
    if (!options.monotonicMinHeight) return undefined
    const content = scroll.current?.querySelector<HTMLElement>(".transcript-inner")
    if (!content) return undefined
    const floor = createMonotonicHeight(content)
    heightFloor.current = floor
    floor.capture()
    // This observer ONLY raises the layout floor. Autoscroll has its own
    // observer and follows the TUI's pinned-bottom rule independently.
    const observer = new ResizeObserver(() => floor.capture())
    observer.observe(content)
    return () => {
      observer.disconnect()
      floor.reset()
      heightFloor.current = null
    }
  }, [options.monotonicMinHeight])
  const requestPage = useCallback((direction: ChatPageDirection) => {
    // Never queue the opposite direction while an indexed page is in flight.
    if (!options.requestBuffer || pending.current.older !== null || pending.current.newer !== null) return
    if (direction === "older" && !hasOlder || direction === "newer" && !hasNewer) return
    const mounted = measuredRows.current
    const boundary = direction === "older" ? mounted[0]?.id : mounted.at(-1)?.id
    if (!boundaryLatch.claim(direction, boundary)) return
    const requestId = nextPageId.current++
    pending.current[direction] = requestId
    options.requestBuffer.push({ type: "page", direction, requestId })
  }, [options.requestBuffer, hasOlder, hasNewer, boundaryLatch])
  const approach = (node: HTMLDivElement) => {
    const size = layout.current?.viewportSize
    if (!size || size.maximum <= 0) return { older: false, newer: false }
    const distance = pageApproachDistance(size.clientHeight)
    return { older: node.scrollTop <= distance, newer: size.maximum - node.scrollTop <= distance }
  }
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget
    if (scrollCorrection.matches(node.scrollTop)) {
      previousScrollTop.current = node.scrollTop
      refreshBottomFade(node)
      return
    }
    const distance = (layout.current?.viewportSize.maximum ?? 0) - node.scrollTop
    const movement = node.scrollTop - previousScrollTop.current
    if (distance <= 1 && !hasNewer) pinnedToBottom.current = true
    else if (hasNewer || node.scrollTop < previousScrollTop.current - 1
      && (!disclosureLayout.current || Math.abs(node.scrollTop - disclosureTop.current) > 1)) {
      pinnedToBottom.current = false
      disclosureLayout.current = false
    }
    // Content/status growth can emit scroll with an unchanged scrollTop.
    // That is layout, not an instruction to stop following the stream.
    previousScrollTop.current = node.scrollTop
    restingAnchor.current = pinnedToBottom.current ? null : capture()
    refreshBottomFade(node)
    pageAnchor.current = null
    // Preload near the approaching boundary while the cursor still has room
    // to travel. Do not request against the actual scroll direction.
    const near = approach(node)
    if (near.older && movement < -0.5 || node.scrollTop <= 1 && movement <= 0) requestPage("older")
    if (near.newer && movement > 0.5 || distance <= 1 && movement >= 0) requestPage("newer")
  }
  // A wheel event at an already-reached boundary does not generate onScroll.
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.target instanceof Element &&
      event.target.closest('.user-bubble__content[data-collapsed="true"]')) return
    const node = event.currentTarget
    scrollCorrection.clear()
    pageAnchor.current = null
    disclosureLayout.current = false
    if (event.deltaY < 0) pinnedToBottom.current = false
    const near = approach(node)
    if (event.deltaY < 0 && (near.older || node.scrollTop <= 1)) requestPage("older")
    if (event.deltaY > 0 && (near.newer || atBottom(node))) requestPage("newer")
  }
  const pageUp = useCallback((): boolean => {
    const node = scroll.current
    if (!node) return false
    scrollCorrection.clear()
    pageAnchor.current = null
    disclosureLayout.current = false
    node.scrollTop = Math.max(0, node.scrollTop - (layout.current?.viewportSize.clientHeight ?? 0) + 24)
    pinnedToBottom.current = false
    refreshBottomFade(node)
    if (approach(node).older || node.scrollTop <= 1) requestPage("older")
    return true
  }, [requestPage])
  const pageDown = useCallback((): boolean => {
    const node = scroll.current
    if (!node) return false
    scrollCorrection.clear()
    pageAnchor.current = null
    disclosureLayout.current = false
    const size = layout.current?.viewportSize
    node.scrollTop = Math.min(size?.scrollHeight ?? 0, node.scrollTop + (size?.clientHeight ?? 0) - 24)
    pinnedToBottom.current = atBottom(node) && !newer.current
    refreshBottomFade(node)
    if (approach(node).newer || atBottom(node)) requestPage("newer")
    return true
  }, [requestPage])
  const pinToBottom = useCallback(() => {
    pinnedToBottom.current = true
    localSendToBottom.current = true
    intent.current = { kind: "bottom" }
  }, [])
  const onDisclosureClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!pinnedToBottom.current || newer.current || !(event.target instanceof Element)
      || !event.target.closest("button[aria-expanded], summary")) return
    // Collapse can clamp scrollTop to zero and reopen BEFORE the browser emits
    // scroll/ResizeObserver. That delayed clamp is layout, not a manual scroll.
    disclosureLayout.current = true
    disclosureTop.current = scroll.current?.scrollTop ?? 0
    if (!disclosureFrame.current) disclosureFrame.current = requestAnimationFrame(() => {
      disclosureFrame.current = 0
      const node = scroll.current
      if (node && disclosureLayout.current && pinnedToBottom.current && !newer.current) {
        layout.current?.measureViewport()
        if (!atBottom(node)) node.scrollTop = layout.current?.viewportSize.scrollHeight ?? 0
        previousScrollTop.current = node.scrollTop
      }
      disclosureLayout.current = false
    })
  }
  return {
    rows, scroll, hasOlder, hasNewer, renderRowId, onScroll, onWheel, pageUp, pageDown, requestPage,
    captureBeforeRowsCommit: (): ScrollIntent | null => {
      const next = intent.current
      if (next?.kind === "page") return { kind: "page", anchor: capturePage() }
      if (next?.kind === "anchor") {
        const anchor = capture()
        return anchor ? { kind: "anchor", anchor } : next
      }
      return next
    },
    rowsCommitted: (snapshot: ScrollIntent) => { intent.current = snapshot },
    onOverlayResize: () => {
      // Overlay padding can change scrollHeight without resizing the viewport
      // or the transcript's min-height box. Refresh the cache in this layout
      // phase; do not wait for a reply row to trigger the next measurement.
      layout.current?.measureViewport()
      resized.current()
    },
    pinToBottom, onDisclosureClick,
    onPointerDown: () => {
      disclosureLayout.current = false
      // A drag is not a fresh page until the mounted boundary really changes.
      scrollCorrection.clear()
      pageAnchor.current = null
    },
  }
}
