import { useCallback, useEffect, useLayoutEffect, useRef, useState, type UIEvent, type KeyboardEvent, type PointerEvent } from "react"
import type { ChatPageDirection, ChatPageResponse, ChatRenderBufferChange, ChatRenderItem, ErrorBannerApi } from "./types.contract.js"
import type { PageAnchor } from "./page_anchor.contract.js"
import type { ChatScrollOptions, ChatScrollMechanics } from "./scroll_controller.contract.js"
import type { ScrollbarReaderInput } from "./scrollbar_input.contract.js"
import type { PageRequestOrigin } from "./page_transaction.contract.js"
export type { ChatScrollOptions } from "./scroll_controller.contract.js"
type ScrollAnchor = { id: string; offset: number; scrollTop: number }
type ScrollIntent = { kind: "bottom" } | { kind: "anchor"; anchor: ScrollAnchor }
  | { kind: "page"; anchor: PageAnchor | null; tools?: PageAnchor[] } | { kind: "offset"; scrollTop: number }
type BoundaryRow = { id: string; top: number; bottom: number }
type PageFrame = {
  scrollTop: number
  viewportHeight: number
  visible: readonly BoundaryRow[]
  topFull: { id: string; distance: number } | null
  bottomFull: { id: string; distance: number } | null
  tools: readonly PageAnchor[]
}
type StagedPage = { requestId: number; direction: ChatPageDirection; rows: readonly ChatRenderItem[]; pane: number }

// Inter-row spacing belongs to the adjacency of the current page, not to
// the retained content. In particular a tail reply gains AI-to-user padding
// when a newer page appends a user row. Measure the content edge, otherwise
// the two rulers demand translations differing by exactly that padding.
function rowContentBottom(row: HTMLElement, box = row.getBoundingClientRect()): number {
  return box.bottom - (Number.parseFloat(getComputedStyle(row).paddingBottom) || 0);
}

export function initialHistoryCommitted(loading: boolean, mounted: readonly ChatRenderItem[], latest: readonly ChatRenderItem[]) {
  return !loading && mounted.length === latest.length && (mounted.length === 0 || mounted[0] === latest[0] && mounted.at(-1) === latest.at(-1));
}
export function followBottomAfterScroll(pinned: boolean, hasNewer: boolean, maximum: number, scrollTop: number) {
  return !hasNewer && (pinned || maximum - scrollTop <= 1);
}
/** Chromium can lower scrollTop when a split resize changes the physical
 * scroll range. That is not reader input and must not release a live-tail pin.
 * Real upward gestures still take precedence, including touch and scrollbar
 * input. Only consult physical geometry on this exceptional upward path. */
export function isBottomResizeClamp(pinned: boolean, movement: number, readerMovingUp: boolean,
  geometryChanged: boolean, physicallyAtBottom: boolean): boolean {
  return pinned && movement < -0.5 && !readerMovingUp && (geometryChanged || physicallyAtBottom);
}
export function useChatScrollController(options: ChatScrollOptions, banner: ErrorBannerApi, mechanics: ChatScrollMechanics) {
  const {
    createTranscriptLayout,
    createPageTransaction,
    createPageWheelGate,
    attachInstantWheelScroll, attachScrollbarInput,
    scrollEdgeReached,
    createPageBoundaryLatch,
    capturePageAnchor,
    pageAnchorTarget,
    createScrollCorrectionTracker
  } = mechanics;
  const [rows, setRows] = useState(() => options.renderBuffer.snapshot());
  // Admission evidence belongs to this buffer commit, not to a Session flag.
  // Keep it through coalesced append/result updates, then consume at paint.
  const liveRowIds = useRef<ReadonlySet<string>>(new Set());
  const liveTokenIds = useRef<ReadonlySet<string>>(new Set());
  const windowRevision = useRef(0);
  const loading = useRef(options.transcriptLoading === true);
  loading.current = options.transcriptLoading === true;
  const [activePane, setActivePane] = useState(0);
  const [stagedPage, setStagedPage] = useState<StagedPage | null>(null);
  const stagingScroll = useRef<HTMLDivElement | null>(null);
  const stagedPageRef = useRef<StagedPage | null>(null);
  stagedPageRef.current = stagedPage;
  const nextPane = useRef(1);
  const pageFrame = useRef<PageFrame | null>(null);
  const switchedPage = useRef<number | null>(null);
  const awaitingSnapshot = useRef<number | null>(null);
  const deferredPageReceipt = useRef<ChatRenderBufferChange | null>(null);
  const finishDeferredPageReceipt = useRef<(change: ChatRenderBufferChange) => void>(() => {});
  const [hasOlder, setHasOlder] = useState(() => options.renderBuffer.historyEdges?.()?.hasOlder ?? true);
  const [hasNewer, setHasNewer] = useState(() => options.renderBuffer.historyEdges?.()?.hasNewer ?? false);
  const [edgeProof, setEdgeProof] = useState(() => options.renderBuffer.historyEdges?.() !== undefined);
  const newer = useRef(hasNewer);
  const [pageTransaction] = useState(() => createPageTransaction(createPageBoundaryLatch()));
  const [pageWheelGate] = useState(createPageWheelGate);
  const [pageProgress, setPageProgress] = useState(pageTransaction.value);
  useEffect(() => {
    const unsubscribe = pageTransaction.subscribe((value) => {
      if (value.phase === "committed" || value.phase === "rejected")
        pageWheelGate.settled(performance.now());
      if (value.phase === "committed") {
        const mounted = measuredRows.current;
        const edge = value.direction === "older" ? mounted[0]?.id : mounted.at(-1)?.id;
        // A genuinely advanced window accepts continued input immediately.
        // Only empty/unchanged receipts need the duplicate-gesture guard.
        if (edge && edge !== value.boundary) pageWheelGate.freshInput();
      }
      setPageProgress(value);
      console.debug("[chat-page]", value);
    });
    return () => {
      unsubscribe();
    };
  }, [pageTransaction, pageWheelGate]);
  useEffect(() => {
    if (pageProgress.phase !== "requested" || pageProgress.requestId === null)
      return;
    const requestId = pageProgress.requestId;
    const id = setTimeout(() => pageTransaction.delayed(requestId), 12000);
    return () => clearTimeout(id);
  }, [pageTransaction, pageProgress.phase, pageProgress.requestId]);
  const [scrollCorrection] = useState(createScrollCorrectionTracker);
  const pageAnchor = useRef<PageAnchor | null>(null);
  const pageCommitGeneration = useRef(0);
  const pageSetupFrame = useRef(0);
  const scroll = useRef<HTMLDivElement | null>(null);
  const pinnedToBottom = useRef(true);
  // Loading the last available page is not an instruction to follow its tail:
  // the old pane was at ITS bottom when pagination began, while unread rows
  // are appended beyond that edge. Only subsequent reader input that reaches
  // the physical bottom of the newly mounted pane may re-arm follow-bottom.
  const awaitingReaderAtLatestBottom = useRef(false);
  const previousScrollTop = useRef(0);
  const readerDirection = useRef<ChatPageDirection | null>(null);
  const nativeWheelInput = useRef<(event: globalThis.WheelEvent) => void>(() => {});
  const scrollbarInput = useRef<(event: ScrollbarReaderInput) => void>(() => {});
  const pointerScrolling = useRef(false);
  const pointerStartTop = useRef<number | null>(null);
  const initialPositionPending = useRef(options.scrollMode === "tui" && options.transcriptLoading !== undefined);
  const openingFollowBottom = useRef(initialPositionPending.current);
  const openingHistoryReady = useRef(false);
  const intent = useRef<ScrollIntent | null>({ kind: "bottom" });
  const idByObject = useRef(new WeakMap<object, string>());
  const nextRowId = useRef(1);
  const restingAnchor = useRef<ScrollAnchor | null>(null);
  const layout = useRef<ReturnType<ChatScrollMechanics["createTranscriptLayout"]> | null>(null);
  const measuredRows = useRef<readonly ChatRenderItem[]>([]);
  const renderRowId = (item: ChatRenderItem): string => {
    if (item.id)
      return item.id;
    if ((item.type === "reply" || item.type === "thinking") && item.tokenStream)
      return `token-stream:${item.tokenStream.ownerId}`;
    let id = idByObject.current.get(item);
    if (!id) {
      id = "ui-row-" + nextRowId.current++;
      idByObject.current.set(item, id);
    }
    return id;
  };
  const atBottom = (node: HTMLDivElement) => (layout.current?.viewportSize.maximum ?? 0) - node.scrollTop <= 1;
  // Before the next React DOM mutation, cached geometry is a cheap near-edge
  // gate; the physical range confirms the reader really is at its live tail.
  // Avoid reading layout on every streamed token while reading old messages.
  const atRestingBottom = (node: HTMLDivElement | null) => !!node && atBottom(node)
    && node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
  const readerReachedLatestBottom = (node: HTMLDivElement) => {
    if (awaitingReaderAtLatestBottom.current && !pageTransaction.active()
      && !newer.current && node.scrollHeight - node.clientHeight - node.scrollTop <= 2) {
      awaitingReaderAtLatestBottom.current = false;
    }
  };
  const refreshBottomFade = (node: HTMLDivElement) => {
    const maximum = layout.current?.viewportSize.maximum ?? 0;
    const scrollable = String(maximum > 0);
    if (node.dataset.scrollable !== scrollable) node.dataset.scrollable = scrollable;
    const value = String((layout.current?.viewportSize.maximum ?? 0) - node.scrollTop > 1);
    if (node.dataset.shadowBottom !== value)
      node.dataset.shadowBottom = value;
  };
  const capture = () => {
    const node = scroll.current;
    if (!node)
      return null;
    const anchor = layout.current?.geometry.anchor(node.scrollTop);
    return anchor ? { ...anchor, scrollTop: node.scrollTop } : null;
  };
  const capturePage = () => {
    const node = scroll.current;
    if (!node)
      return null;
    const viewportTop = node.getBoundingClientRect().top + node.clientTop;
    const boxes = Array.from(node.querySelectorAll<HTMLElement>(".transcript-inner > .transcript-row[data-row-id]"), (row) => {
      const box = row.getBoundingClientRect();
      return { id: row.dataset.rowId ?? "", top: box.top - viewportTop, bottom: box.bottom - viewportTop };
    });
    return capturePageAnchor(boxes, node.clientHeight, node.scrollTop);
  };
  // Synchronous receipt made AFTER dispatching a page request and BEFORE any
  // staging tree exists. Include partially visible rows, but use the nearest
  // fully visible row at each viewport edge as the two independent rulers.
  const capturePageFrame = (): PageFrame | null => {
    const node = scroll.current;
    if (!node) return null;
    const viewportTop = node.getBoundingClientRect().top + node.clientTop;
    const viewportHeight = node.clientHeight;
    const visible: BoundaryRow[] = [];
    const full: BoundaryRow[] = [];
    for (const row of node.querySelectorAll<HTMLElement>(".transcript-inner > .transcript-row[data-row-id]")) {
      const box = row.getBoundingClientRect();
      const top = box.top - viewportTop, bottom = rowContentBottom(row, box) - viewportTop;
      const id = row.dataset.rowId;
      if (!id || bottom <= 0 || top >= viewportHeight || bottom <= top) continue;
      const candidate = { id, top, bottom };
      visible.push(candidate);
      if (top >= -0.5 && bottom <= viewportHeight + 0.5) full.push(candidate);
    }
    return {
      scrollTop: node.scrollTop, viewportHeight, visible,
      topFull: full.length ? { id: full[0]!.id, distance: full[0]!.top } : null,
      bottomFull: full.length ? { id: full[full.length - 1]!.id,
        distance: viewportHeight - full[full.length - 1]!.bottom } : null,
      tools: captureToolPages(),
    };
  };
  const pageFrameAnchor = (frame: PageFrame | null, direction: ChatPageDirection): PageAnchor | null => {
    if (!frame) return null;
    void direction;
    // The pair of complete-row edge distances was already verified before
    // promotion. This retained fallback covers subsequent normal row reflows.
    return { scrollTop: frame.scrollTop,
      candidates: frame.visible.map(row => ({ id: row.id, offset: row.top })) };
  };
  const mirrorRetainedRowState = (oldPane: HTMLDivElement, nextPane: HTMLDivElement): boolean => {
    // An independently mounted React tree starts its disclosures from their
    // defaults. A retained row MUST keep the reader's current expansion state
    // before its height can be compared to the previous page's two edge rulers.
    const nextRows = new Map(Array.from(nextPane.querySelectorAll<HTMLElement>(
      ".transcript-inner > .transcript-row[data-row-id]"), row => [row.dataset.rowId, row]));
    let changed = false;
    for (const oldRow of oldPane.querySelectorAll<HTMLElement>(
      ".transcript-inner > .transcript-row[data-row-id]")) {
      const nextRow = nextRows.get(oldRow.dataset.rowId);
      if (!nextRow) continue;
      for (const selector of [
        ".tool-group__statistics[aria-expanded]",
        ".chat-thinking__summary[aria-expanded]",
        ".user-bubble__toggle[aria-expanded]",
        ".file-change-history-toggle[aria-pressed]",
      ]) {
        const oldToggle = oldRow.querySelector<HTMLButtonElement>(selector);
        const nextToggle = nextRow.querySelector<HTMLButtonElement>(selector);
        if (!oldToggle || !nextToggle) continue;
        const attribute = selector.includes("aria-pressed") ? "aria-pressed" : "aria-expanded";
        if (oldToggle.getAttribute(attribute) !== nextToggle.getAttribute(attribute)) {
          nextToggle.click();
          changed = true;
        }
      }
      // The file-list disclosure has no aria-expanded marker; its visible
      // count is the actual state that determines its rendered height.
      const oldCount = oldRow.querySelectorAll(".file-change-list > .file-change-line").length;
      const nextCount = nextRow.querySelectorAll(".file-change-list > .file-change-line").length;
      if (oldCount && nextCount && oldCount !== nextCount) {
        const toggle = nextRow.querySelector<HTMLButtonElement>(".file-change-more:not([disabled])");
        if (toggle) {
          toggle.click();
          changed = true;
        }
      }
    }
    // Execute status/error disclosures are peers inside a run. Match their
    // stable row IDs, rather than the run's first row or child index.
    const nextBranches = new Map(Array.from(nextPane.querySelectorAll<HTMLElement>(
      ".execute-reason-branch[data-row-id]"), row => [row.dataset.rowId, row]));
    for (const branch of oldPane.querySelectorAll<HTMLElement>(".execute-reason-branch[data-row-id]")) {
      const before = branch.querySelector<HTMLButtonElement>(".execute-reason-label[aria-expanded]");
      const after = nextBranches.get(branch.dataset.rowId)?.querySelector<HTMLButtonElement>(".execute-reason-label[aria-expanded]");
      if (before && after && before.getAttribute("aria-expanded") !== after.getAttribute("aria-expanded")) {
        after.click();
        changed = true;
      }
    }
    return changed;
  };
  const rebaseFrameIfOldPaneMoved = (): void => {
    const node = scroll.current, saved = pageFrame.current;
    if (!node || !saved) return;
    const viewportTop = node.getBoundingClientRect().top + node.clientTop;
    const oldRows = new Map(Array.from(node.querySelectorAll<HTMLElement>(
      ".transcript-inner > .transcript-row[data-row-id]"), row => [row.dataset.rowId, row]));
    const top = saved.topFull && oldRows.get(saved.topFull.id);
    const bottom = saved.bottomFull && oldRows.get(saved.bottomFull.id);
    const movedTop = !!(top && saved.topFull && Math.abs(
      top.getBoundingClientRect().top - viewportTop - saved.topFull.distance) > 1);
    const movedBottom = !!(bottom && saved.bottomFull && Math.abs(
      node.clientHeight - (rowContentBottom(bottom) - viewportTop)
        - saved.bottomFull.distance) > 1);
    if (node.clientHeight !== saved.viewportHeight || movedTop || movedBottom)
      pageFrame.current = capturePageFrame();
  };
  const positionStagedPage = (node: HTMLDivElement, frame: PageFrame | null): boolean => {
    if (!frame) return false;
    const top = node.getBoundingClientRect().top + node.clientTop;
    const height = node.clientHeight;
    if (Math.abs(height - frame.viewportHeight) > 1) return false;
    const byId = new Map(Array.from(node.querySelectorAll<HTMLElement>(
      ".transcript-inner > .transcript-row[data-row-id]"), row => [row.dataset.rowId, row]));
    // A short viewport can show the entire old 240-row window (collapsed
    // tool groups). Paging legitimately evicts some fully visible rows.
    // Retain both rulers whenever their source rows survive. Only replace an
    // evicted ruler with another actually retained complete visible row.
    // A retained ID missing from the staged DOM is still a contract failure.
    const nextIds = new Set(stagedPageRef.current?.rows.map(renderRowId) ?? []);
    if (frame.topFull && nextIds.has(frame.topFull.id) && !byId.has(frame.topFull.id)
      || frame.bottomFull && nextIds.has(frame.bottomFull.id) && !byId.has(frame.bottomFull.id)) return false;
    const retainedFull = frame.visible.filter(row =>
      row.top >= -0.5 && row.bottom <= frame.viewportHeight + 0.5 && byId.has(row.id));
    const first = retainedFull[0], last = retainedFull.at(-1);
    const topFull = frame.topFull && byId.has(frame.topFull.id) ? frame.topFull
      : first ? {id:first.id,distance:first.top} : null;
    const bottomFull = frame.bottomFull && byId.has(frame.bottomFull.id) ? frame.bottomFull
      : last ? {id:last.id,distance:frame.viewportHeight-last.bottom} : null;
    const topRow = topFull ? byId.get(topFull.id) : null;
    const bottomRow = bottomFull ? byId.get(bottomFull.id) : null;
    const targetTop = topRow && topFull
      ? node.scrollTop + topRow.getBoundingClientRect().top - top - topFull.distance : null;
    const targetBottom = bottomRow && bottomFull
      ? node.scrollTop + rowContentBottom(bottomRow) - top
        - (height - bottomFull.distance) : null;
    // Both rulers describe ONE translation in the same geometry. If they
    // disagree, staging is not ready: never choose/average one and move on.
    if (targetTop !== null && targetBottom !== null && Math.abs(targetTop - targetBottom) > 1)
      return false;
    let target = targetTop ?? targetBottom;
    if (target === null) {
      for (const candidate of frame.visible) {
        const row = byId.get(candidate.id);
        if (row) {
          target = node.scrollTop + row.getBoundingClientRect().top - top - candidate.top;
          break;
        }
      }
    }
    if (target === null) return frame.visible.length === 0;
    const boundedTarget = Math.max(0, Math.min(Math.max(0, node.scrollHeight - height), target));
    // A short page (notably a collapsed tool-run viewport) may have no
    // physical scroll range to preserve the old coordinate. Both retained
    // rulers still have to agree on one translation, but at the physical
    // limit verify their common displacement instead of waiting forever
    // for an impossible scrollTop. Ordinary pages retain the exact anchors.
    const boundaryDisplacement = target - boundedTarget;
    node.scrollTop = boundedTarget;
    if (topRow && topFull
      && Math.abs(topRow.getBoundingClientRect().top - top - topFull.distance - boundaryDisplacement) > 1)
      return false;
    if (bottomRow && bottomFull
      && Math.abs(height - (rowContentBottom(bottomRow) - top) - bottomFull.distance + boundaryDisplacement) > 1)
      return false;
    restoreToolPages(node, frame.tools);
    return true;
  };
  const captureToolPages = (): PageAnchor[] => {
    const result: PageAnchor[] = [];
    for (const pane of scroll.current?.querySelectorAll<HTMLElement>(".tool-group__scroll:not([hidden])") ?? []) {
      const top = pane.getBoundingClientRect().top + pane.clientTop;
      const boxes = Array.from(pane.querySelectorAll<HTMLElement>(".tool-group__content > .transcript-row[data-row-id]"), row => {
        const box = row.getBoundingClientRect();
        return { id: row.dataset.rowId ?? "", top: box.top - top, bottom: box.bottom - top };
      });
      const anchor = capturePageAnchor(boxes, pane.clientHeight, pane.scrollTop);
      if (anchor) result.push(anchor);
    }
    return result;
  };
  const restoreToolPages = (node: HTMLDivElement, anchors: readonly PageAnchor[]) => {
    const rows = new Map(Array.from(node.querySelectorAll<HTMLElement>(".tool-group__content > .transcript-row[data-row-id]"), row => [row.dataset.rowId, row]));
    for (const anchor of anchors) {
      const retained = anchor.candidates.map(candidate => rows.get(candidate.id)).find(Boolean);
      const pane = retained?.closest<HTMLElement>(".tool-group__scroll");
      if (!pane || pane.hidden) continue;
      const top = pane.getBoundingClientRect().top + pane.clientTop;
      const target = pageAnchorTarget(anchor, id => {
        const row = rows.get(id);
        return row && pane.contains(row) ? row.getBoundingClientRect().top - top : undefined;
      }, pane.scrollTop, Math.max(0, pane.scrollHeight - pane.clientHeight));
      if (target !== null) pane.dispatchEvent(new CustomEvent("hh-tool-group-restore", { detail: { scrollTop: target } }));
    }
  };
  const restorePage = (node: HTMLDivElement, anchor: PageAnchor | null) => {
    if (!anchor)
      return;
    const viewportTop = node.getBoundingClientRect().top + node.clientTop;
    const target = pageAnchorTarget(anchor, (id) => {
      const row = layout.current?.element(id);
      return row ? row.getBoundingClientRect().top - viewportTop : undefined;
    }, node.scrollTop, layout.current?.viewportSize.maximum ?? 0);
    if (target === null)
      return;
    const before = node.scrollTop;
    if (Math.abs(target - before) > 0.5)
      node.scrollTop = target;
    if (pointerScrolling.current) pointerStartTop.current = node.scrollTop;
    if (Math.abs(node.scrollTop - before) > 0.5 || Math.abs(node.scrollTop - anchor.scrollTop) > 0.5)
      scrollCorrection.record(node.scrollTop);
  };
  const restoreAnchor = (node: HTMLDivElement, anchor: ScrollAnchor, structural = false) => {
    const top = layout.current?.geometry.top(anchor.id);
    if (top === undefined) {
      if (structural)
        node.scrollTop = anchor.scrollTop;
      return;
    }
    const moved = Math.abs(top - anchor.scrollTop - anchor.offset) > 0.000001;
    if (structural || moved) {
      const target = top - anchor.offset;
      if (Math.abs(node.scrollTop - target) > 0.000001)
        node.scrollTop = target;
    }
  };
  const settle = (direction: ChatPageDirection, response?: ChatPageResponse) => {
    if (!response || pageTransaction.received(response) !== direction)
      return;
    if (response.rejected)
      return;
    if (response.hasOlder !== undefined && response.hasNewer !== undefined)
      setEdgeProof(true);
    if (direction === "older")
      setHasOlder(response.hasMore);
    else {
      setHasNewer(response.hasMore);
      newer.current = response.hasMore;
    }
    if (response.hasOlder !== undefined)
      setHasOlder(response.hasOlder);
    if (response.hasNewer !== undefined) {
      setHasNewer(response.hasNewer);
      newer.current = response.hasNewer;
    }
  };
  const resized = useRef(() => {});
  resized.current = () => {
    const node = scroll.current, measured = layout.current;
    if (!node || !measured)
      return;
    // Layout observer/overlay owner has already refreshed viewport bounds.
    // Loading overlays never change row geometry. The receipt restores the
    // current reading anchor in the rows commit, not at request dispatch.
    if (pageTransaction.active()) {
      // A resized viewport changes the ruler itself. Rebase against the
      // still-visible old DOM; a staged pane never supplies snapshot geometry.
      pageFrame.current = capturePageFrame();
      refreshBottomFade(node);
      return;
    }
    if (intent.current?.kind === "page") {
      refreshBottomFade(node);
      return;
    }
    if (openingFollowBottom.current && openingHistoryReady.current && !newer.current) {
      if (!atBottom(node))
        node.scrollTop = measured.viewportSize.scrollHeight;
      pinnedToBottom.current = true;
      previousScrollTop.current = node.scrollTop;
      restingAnchor.current = null;
      refreshBottomFade(node);
      return;
    }
    if (pinnedToBottom.current && !newer.current && !awaitingReaderAtLatestBottom.current) {
      if (!atBottom(node))
        node.scrollTop = measured.viewportSize.scrollHeight;
    } else if (pageAnchor.current) {
      restorePage(node, pageAnchor.current);
    } else if (restingAnchor.current)
      restoreAnchor(node, restingAnchor.current);
    if (!newer.current && !awaitingReaderAtLatestBottom.current && atBottom(node))
      pinnedToBottom.current = true;
    previousScrollTop.current = node.scrollTop;
    restingAnchor.current = pinnedToBottom.current ? null : capture();
    refreshBottomFade(node);
  };
  useLayoutEffect(() => {
    const node = scroll.current, inner = node?.querySelector<HTMLElement>(".transcript-inner");
    if (!node || !inner)
      return;
    const measured = createTranscriptLayout(node, inner, () => resized.current());
    // Both the transcript and the adjacent scrollbar feed one wheel animator.
    // Separate listeners maintain separate targets and can fight one another
    // when the pointer moves across their shared edge during a wheel gesture.
    const region = node.parentElement ?? node;
    const detachWheel = attachInstantWheelScroll(node, () => measured.viewportSize,
      event => nativeWheelInput.current(event), region);
    const surface = node.parentElement?.querySelector<HTMLElement>(".chat-transcript-scrollbar");
    const detachScrollbar = surface ? attachScrollbarInput(node, surface, () => measured.viewportSize,
      event => scrollbarInput.current(event)) : () => {};
    layout.current = measured;
    measuredRows.current = [];
    return () => {
      cancelAnimationFrame(pageSetupFrame.current);
      detachScrollbar();
      detachWheel();
      measured.dispose();
      layout.current = null;
    };
  }, [activePane]);
  useEffect(() => {
    let previousRows = options.renderBuffer.snapshot();
    liveRowIds.current = new Set();
    liveTokenIds.current = new Set();
    windowRevision.current++;
    setRows(previousRows);
    const initial = options.renderBuffer.historyEdges?.();
    setEdgeProof(initial !== undefined);
    if (initial) {
      setHasOlder(initial.hasOlder);
      setHasNewer(initial.hasNewer);
      newer.current = initial.hasNewer;
    }
    let frame = 0;
    const commit = (change?: ChatRenderBufferChange) => {
      const response = change && "response" in change ? change.response : undefined;
      // Request zero is reserved for the initial authoritative range receipt,
      // not an outstanding UI Page transaction.
      if (response?.requestId === 0 && !response.rejected
        && typeof response.hasOlder === "boolean" && typeof response.hasNewer === "boolean") {
        setEdgeProof(true);
        setHasOlder(response.hasOlder);
        setHasNewer(response.hasNewer);
        newer.current = response.hasNewer;
      }
      if (response && awaitingSnapshot.current === response.requestId) {
        // An in-memory/mock request may synchronously deliver its reply from
        // push(). It MUST NOT begin staging until dispatch returns and the old
        // DOM snapshot has been captured in the same call stack.
        deferredPageReceipt.current = change ?? null;
        return;
      }
      const direction = !response ? undefined : pageTransaction.match(response) ?? (!options.requestBuffer && change?.type === "batch" ? change.direction : undefined);
      if (!direction && options.requestBuffer && pageTransaction.value().phase === "received") {
        // Streaming changes during preparation only affect the invisible next
        // pane. Never reconcile the old, visible page with the new buffer.
        const next = options.renderBuffer.snapshot();
        setStagedPage(current => current ? { ...current, rows: next } : current);
        return;
      }
      const node = scroll.current;
      // Follow is a latched reader intent, not a distance sampled during reflow.
      const keepBottom = !direction && !newer.current && !awaitingReaderAtLatestBottom.current
        && !pageTransaction.active() && (pinnedToBottom.current || atRestingBottom(node));
      if (!direction && node && !keepBottom && openingHistoryReady.current)
        openingFollowBottom.current = false;
      const anchor = keepBottom || direction ? null : capture();
      const applyingPage = direction !== undefined && response?.rejected !== true
        && !!options.requestBuffer;
      if (!applyingPage && intent.current?.kind !== "page")
        intent.current = keepBottom ? { kind: "bottom" } : anchor ? { kind: "anchor", anchor } : node ? { kind: "offset", scrollTop: node.scrollTop } : null;
      if (applyingPage) {
        pinnedToBottom.current = false;
        openingFollowBottom.current = false;
        intent.current = null;
        if (direction) settle(direction, response);
        // The visible tree is NEVER mutated by a page receipt. A separate
        // offscreen pane gets the complete next window and is measured first.
        setStagedPage({ requestId: response!.requestId, direction: direction!,
          rows: options.renderBuffer.snapshot(), pane: nextPane.current++ });
        return;
      }
      if (direction) settle(direction, response);
      setRows(options.renderBuffer.snapshot());
    };
    const unsubscribe = options.renderBuffer.subscribe((change) => {
      if (change.type === "error_banner") {
        banner.show(change.item.summary, change.item.raw, change.item.status);
        return;
      }
      const nextRows = options.renderBuffer.snapshot();
      const receipt = "response" in change ? change.response : undefined;
      const page = change.type === "batch" && change.direction !== undefined;
      const mutations = change.type === "batch" ? change.mutations : [change];
      // Root's bounded newest window rolls forward during live Sends. A
      // receipt-free append + trim_start with retained ordered overlap is not
      // a history navigation. Preserve the live owner's geometry receipts.
      const removed = mutations.reduce((count, mutation) => count + (mutation.type === "trim_start" ? mutation.count : 0), 0);
      const retained = previousRows.slice(removed);
      const rollingTail = removed > 0 && retained.length > 0 && !receipt && !page && !newer.current
        && mutations.some(mutation => mutation.type === "append" && mutation.items.length > 0)
        && mutations.every(mutation => mutation.type === "append" || mutation.type === "trim_start" || mutation.type === "update")
        && nextRows.length > retained.length && retained.every((row, index) => renderRowId(row) === renderRowId(nextRows[index]!));
      const windowChanged = !!receipt || page || mutations.some(mutation => mutation.type === "clear" || mutation.type === "prepend" || mutation.type === "trim_start" && !rollingTail || mutation.type === "trim_end");
      if (windowChanged) windowRevision.current++;
      if (windowChanged || loading.current || newer.current || stagedPageRef.current) {
        liveRowIds.current = new Set();
        liveTokenIds.current = new Set();
      } else {
        const pendingTokens = new Set(liveTokenIds.current);
        for (const mutation of mutations) {
          if (mutation.type !== "update") continue;
          const previous = previousRows.find(row => renderRowId(row) === mutation.id);
          const next = mutation.item;
          if (previous && (previous.type === "reply" || previous.type === "thinking")
            && (next.type === "reply" || next.type === "thinking") && previous.type === next.type
            && previous.tokenStream && (
              next.tokenStream && previous.tokenStream.ownerId === next.tokenStream.ownerId && next.tokenStream.frame > previous.tokenStream.frame
              // The Native text snapshot/EOF removes tokenStream even when
              // replacing the same live stream's final Markdown geometry.
              || !next.tokenStream && !!previous.streamId && previous.streamId === next.streamId
                && previous.sendId === next.sendId && previous.activeSessionId === next.activeSessionId
            )) pendingTokens.add(renderRowId(next));
          else pendingTokens.delete(renderRowId(next));
        }
        liveTokenIds.current = pendingTokens;
        const inserted = mutations.flatMap(mutation => mutation.type === "append" || mutation.type === "splice"
          ? mutation.items : []);
        if (inserted.length) {
          const known = new Set(previousRows.map(renderRowId));
          const pending = new Set(liveRowIds.current);
          for (const row of inserted) {
            const id = renderRowId(row);
            if ((row.type === "tool" || row.type === "reply" || row.type === "thinking") && !known.has(id)) pending.add(id);
          }
          liveRowIds.current = pending;
        }
      }
      previousRows = nextRows;
      const contentOnly = change.type === "update" || change.type === "batch" && !change.direction && !change.response && change.mutations.every((mutation) => mutation.type === "update");
      if (contentOnly) {
        if (!frame)
          frame = requestAnimationFrame(() => {
            frame = 0;
            commit();
          });
      } else {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        commit(change);
      }
    });
    finishDeferredPageReceipt.current = change => commit(change);
    return () => {
      unsubscribe();
      finishDeferredPageReceipt.current = () => {};
      if (frame)
        cancelAnimationFrame(frame);
    };
  }, [options.renderBuffer, banner]);
  useLayoutEffect(() => {
    liveRowIds.current = new Set();
    liveTokenIds.current = new Set();
    const node = scroll.current;
    const pendingIntent = intent.current;
    if (!node)
      return;
    const previous = measuredRows.current;
    const structural = previous.length !== rows.length || rows.some((row, index) => {
      const old = previous[index];
      return old !== row && (old.type !== row.type || renderRowId(old) !== renderRowId(row));
    });
    measuredRows.current = rows;
    pageTransaction.mounted(rows[0]?.id, rows.at(-1)?.id);
    if (structural) {
      const elements = Array.from(node.querySelectorAll<HTMLElement>(".transcript-inner > .transcript-row[data-row-id]"));
      layout.current?.sync(elements);
    }
    if (pendingIntent) {
      intent.current = null;
      if (pendingIntent.kind === "bottom") {
        // A tail-only content update can grow the DOM without changing any
        // row identity. The cached viewport maximum may still describe the
        // PREVIOUS paint, so comparing it to scrollTop would incorrectly say
        // "already at bottom" and leave the reader above the live tail.
        layout.current?.measureViewport();
        node.scrollTop = node.scrollHeight;
      } else if (pendingIntent.kind === "offset")
        node.scrollTop = pendingIntent.scrollTop;
      else if (pendingIntent.kind === "page") {
        restoreToolPages(node, pendingIntent.tools ?? []);
        restorePage(node, pendingIntent.anchor);
      } else
        restoreAnchor(node, pendingIntent.anchor, structural);
      if (pendingIntent.kind === "bottom")
        pageAnchor.current = null;
    }
    if (openingFollowBottom.current && openingHistoryReady.current && !newer.current) {
      if (!atBottom(node))
        node.scrollTop = layout.current?.viewportSize.scrollHeight ?? 0;
      pageAnchor.current = null;
    }
    if (switchedPage.current !== null && switchedPage.current === pageTransaction.value().requestId) {
      // The staged pane was already positioned BEFORE this visible commit.
      switchedPage.current = null;
      pageFrame.current = null;
      pageTransaction.committed();
    }
    // A row/height commit cannot revoke follow. Explicit reader input (or
    // entering an older history window) is responsible for releasing the latch.
    pinnedToBottom.current = !newer.current && !awaitingReaderAtLatestBottom.current && (pinnedToBottom.current
      || pendingIntent?.kind === "bottom" || pendingIntent?.kind === "page" && atBottom(node));
    previousScrollTop.current = node.scrollTop;
    restingAnchor.current = pinnedToBottom.current ? null : capture();
    refreshBottomFade(node);
  }, [rows, activePane]);
  useLayoutEffect(() => {
    if (!stagedPage) return;
    const staged = stagingScroll.current;
    if (!staged) return;
    const requestId = stagedPage.requestId;
    // React has committed the staged DOM. Measure after descendant layout
    // effects, and re-evaluate only on a real mutation or layout change.
    // No presentation host or animation-frame receipt owns this transaction.
    let disposed = false;
    let queued = false;
    let promoted = false;
    const schedule = () => {
      if (disposed || queued || promoted) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!disposed && !promoted) setup();
      });
    };
    const setup = () => {
      if (pageTransaction.value().phase !== "received" || pageTransaction.value().requestId !== requestId)
        return;
      const current = stagedPageRef.current;
      const oldPane = scroll.current;
      if (!current || current.requestId !== requestId || !oldPane) return;
      rebaseFrameIfOldPaneMoved();
      // Hidden React descendants may mount with independent disclosure state.
      // Wait for the resulting DOM commit before measuring.
      if (mirrorRetainedRowState(oldPane, staged)) return;
      if (!positionStagedPage(staged, pageFrame.current)) {
        // Never promote a DOM which fails either independent edge invariant.
        // Observers below will deliver new evidence, not speculative retries.
        return;
      }
      promoted = true;
      pageAnchor.current = pageFrameAnchor(pageFrame.current, stagedPage.direction);
      ++pageCommitGeneration.current;
      intent.current = null;
      switchedPage.current = requestId;
      setActivePane(current.pane);
      setRows(current.rows);
      setStagedPage(null);
    };
    const resize = new ResizeObserver(schedule);
    const observed = new Set<Element>();
    const observeLayout = () => {
      const next = new Set<Element>();
      for (const pane of [scroll.current, staged]) {
        if (!pane) continue;
        next.add(pane);
        const inner = pane.querySelector(".transcript-inner");
        if (!inner) continue;
        next.add(inner);
        for (const row of inner.querySelectorAll(":scope > .transcript-row")) next.add(row);
      }
      for (const element of observed) if (!next.has(element)) {
        resize.unobserve(element);
        observed.delete(element);
      }
      for (const element of next) if (!observed.has(element)) {
        observed.add(element);
        resize.observe(element);
      }
    };
    const mutations = new MutationObserver(() => { observeLayout(); schedule(); });
    const mutationOptions = { childList: true, subtree: true, characterData: true, attributes: true };
    mutations.observe(staged, mutationOptions);
    if (scroll.current) mutations.observe(scroll.current, mutationOptions);
    const oldPane = scroll.current;
    oldPane?.addEventListener("scroll", schedule, { passive: true });
    observeLayout();
    schedule();
    return () => {
      disposed = true;
      mutations.disconnect();
      resize.disconnect();
      oldPane?.removeEventListener("scroll", schedule);
    };
  }, [stagedPage?.requestId, stagedPage?.pane]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || !initialPositionPending.current || !initialHistoryCommitted(options.transcriptLoading === true, rows, options.renderBuffer.snapshot()))
      return;
    layout.current?.measureViewport();
    if (openingFollowBottom.current)
      node.scrollTo({ top: node.scrollHeight, behavior: "instant" });
    openingHistoryReady.current = true;
    initialPositionPending.current = false;
    intent.current = null;
    pageAnchor.current = null;
    pinnedToBottom.current = !newer.current && (openingFollowBottom.current || pinnedToBottom.current || atBottom(node));
    previousScrollTop.current = node.scrollTop;
    restingAnchor.current = pinnedToBottom.current ? null : capture();
    refreshBottomFade(node);
  }, [options.transcriptLoading, rows]);
  const requestPage = useCallback((direction: ChatPageDirection, origin: PageRequestOrigin = "scroll", repeat = false) => {
    if (!options.requestBuffer)
      return;
    const mounted = measuredRows.current;
    // The backend cursor is not a render-row ID. Empty projected ranges can
    // still have earlier/later durable rows. This local latch key is never
    // sent to Root; Chat's page owner chooses the actual boundary.
    const boundary = (direction === "older" ? mounted[0]?.id : mounted.at(-1)?.id)
      ?? (edgeProof ? "empty-window:" + direction : undefined);
    const request = pageTransaction.begin(direction, boundary, direction === "older" ? hasOlder : hasNewer, origin, repeat);
    if (!request)
      return;
    if (direction === "newer") {
      awaitingReaderAtLatestBottom.current = true;
      pinnedToBottom.current = false;
      openingFollowBottom.current = false;
    }
    readerDirection.current = null; // This input authorized this request, not a later layout event.
    pageWheelGate.request();
    awaitingSnapshot.current = request.requestId;
    try {
      options.requestBuffer.push(request);
      // The request has been dispatched. Capture synchronously in this SAME
      // call stack; no staging render can be created before this returns.
      pageFrame.current = capturePageFrame();
      awaitingSnapshot.current = null;
      const receipt = deferredPageReceipt.current;
      deferredPageReceipt.current = null;
      if (receipt) finishDeferredPageReceipt.current(receipt);
    } catch (cause) {
      awaitingSnapshot.current = null;
      deferredPageReceipt.current = null;
      pageTransaction.rejected(request.requestId);
      banner.show("Không gửi được yêu cầu tải trang", String(cause), "error");
    }
  }, [options.requestBuffer, hasOlder, hasNewer, edgeProof, pageTransaction, pageWheelGate, banner]);
  const pageEdge = (node: HTMLDivElement, direction: ChatPageDirection) => !!options.requestBuffer && scrollEdgeReached(node.scrollTop, Math.max(0, node.scrollHeight - node.clientHeight), direction);
  const checkScrollBoundary = (node: HTMLDivElement, origin: PageRequestOrigin = "scroll", explicitDirection?: ChatPageDirection) => {
    if (!options.requestBuffer)
      return;
    const maximum = Math.max(0, node.scrollHeight - node.clientHeight);
    const top = scrollEdgeReached(node.scrollTop, maximum, "older");
    const bottom = scrollEdgeReached(node.scrollTop, maximum, "newer");
    if (!top)
      pageTransaction.left("older");
    if (!bottom)
      pageTransaction.left("newer");
    // Once the reader has entered the page interior, reaching either end is
    // a new boundary arrival even during continuous wheel input. A cooldown
    // must not strand traversal of a full page until the wheel becomes idle.
    if (!top && !bottom)
      pageWheelGate.freshInput();
    if (pageTransaction.active() || pageWheelGate.holdsRequests())
      return;
    if (explicitDirection) {
      if (explicitDirection === "older" && top || explicitDirection === "newer" && bottom)
        requestPage(explicitDirection, origin, true);
    }
    // Layout, anchoring and scrollend never authorize another history read.
    // Only a direction established by wheel, keyboard or scrollbar input does.
  };
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    const movement = node.scrollTop - previousScrollTop.current;
    if (scrollCorrection.matches(node.scrollTop)) {
      previousScrollTop.current = node.scrollTop;
      refreshBottomFade(node);
      return;
    }
    const readerMovingUp = readerDirection.current === "older"
      || pointerScrolling.current && pointerStartTop.current !== null && node.scrollTop < pointerStartTop.current - 0.5;
    // A split resize can change both wrapping and the viewport's height
    // BEFORE ResizeObserver publishes its next cache. Chromium may clamp the
    // scroll coordinate and dispatch scroll first. Do not interpret that
    // geometry-only movement as an upward reading gesture.
    let resizeClamp = false;
    if (pinnedToBottom.current && movement < -0.5 && !readerMovingUp) {
      const size = layout.current?.viewportSize;
      const physicalHeight = node.scrollHeight, physicalViewport = node.clientHeight;
      resizeClamp = isBottomResizeClamp(true, movement, false,
        !!size && (Math.abs(physicalHeight - size.scrollHeight) > 1
          || Math.abs(physicalViewport - size.clientHeight) > 1),
        physicalHeight - physicalViewport - node.scrollTop <= 2);
    }
    if (Math.abs(movement) > 0.5 && !resizeClamp) {
      // Unmatched native movement is reader-owned, not an anchor correction.
      pageAnchor.current = null;
      ++pageCommitGeneration.current;
    }
    // Mobile browsers cancel the touch pointer when native momentum/scrolling
    // takes ownership. That clears pointerScrolling BEFORE the scroll event.
    // Unmatched upward scroll is reader intent regardless of pointer state:
    // otherwise the latched follow-bottom branch below pushes every touch
    // move straight back to the tail and prevents historical pagination.
    if (movement < -0.5 && !resizeClamp) {
      openingFollowBottom.current = false;
      pinnedToBottom.current = false;
      pageAnchor.current = null;
      ++pageCommitGeneration.current;
    }
    if (movement > 0.5 && (pointerScrolling.current || readerDirection.current === "newer")) {
      pageAnchor.current = null;
      ++pageCommitGeneration.current;
    }
    if (pointerScrolling.current && pointerStartTop.current !== null && Math.abs(node.scrollTop - pointerStartTop.current) > 0.5) {
      openingFollowBottom.current = false;
      if (!atBottom(node))
        pinnedToBottom.current = false;
    }
    if (openingFollowBottom.current && openingHistoryReady.current && !newer.current) {
      if (!atBottom(node)) {
        layout.current?.measureViewport();
        if (!atBottom(node))
          node.scrollTop = layout.current?.viewportSize.scrollHeight ?? 0;
      }
      pinnedToBottom.current = true;
      previousScrollTop.current = node.scrollTop;
      restingAnchor.current = null;
      refreshBottomFade(node);
      return;
    }
    // A physical scroll can come from the native scrollbar, touch inertia or
    // browser keyboard scrolling without a preceding wheel/pointer callback.
    // The real scroll movement establishes its direction; reaching the edge
    // must not depend on which input device happened to supply it.
    const direction = readerDirection.current ?? (Math.abs(movement) > 0.5 && !resizeClamp
      ? movement < 0 ? "older" : "newer" : undefined);
    checkScrollBoundary(node, "scroll", direction);
    if (!pageTransaction.active() && Math.abs(movement) > 0.5 && !resizeClamp)
      readerReachedLatestBottom(node);
    const maximum = layout.current?.viewportSize.maximum ?? 0;
    pinnedToBottom.current = !pageTransaction.active() && !awaitingReaderAtLatestBottom.current
      && followBottomAfterScroll(pinnedToBottom.current, hasNewer, maximum, node.scrollTop);
    if (pinnedToBottom.current && !atBottom(node)) {
      layout.current?.measureViewport();
      node.scrollTop = layout.current?.viewportSize.scrollHeight ?? node.scrollHeight;
    }
    previousScrollTop.current = node.scrollTop;
    restingAnchor.current = pinnedToBottom.current ? null : capture();
    refreshBottomFade(node);
    if (pageTransaction.active() && Math.abs(movement) > 0.5
      && (readerDirection.current !== null || pointerScrolling.current))
      pageFrame.current = capturePageFrame();
    if (!pointerScrolling.current)
      readerDirection.current = null;
  };
  scrollbarInput.current = input => {
    if (input.phase === "end") {
      pointerScrolling.current = false;
      pointerStartTop.current = null;
      readerDirection.current = null;
      return;
    }
    const node = scroll.current;
    if (!node) return;
    pageWheelGate.freshInput();
    pointerScrolling.current = true;
    if (input.phase === "begin") pointerStartTop.current = node.scrollTop;
    if (input.phase === "move") {
      if (input.direction === "older") {
        openingFollowBottom.current = false;
        pinnedToBottom.current = false;
      } else {
        readerReachedLatestBottom(node);
        pinnedToBottom.current = followBottomAfterScroll(pinnedToBottom.current, newer.current,
          layout.current?.viewportSize.maximum ?? 0, node.scrollTop)
          && !awaitingReaderAtLatestBottom.current && !pageTransaction.active();
      }
    }
    scrollCorrection.clear();
    pageAnchor.current = null;
    ++pageCommitGeneration.current;
    restingAnchor.current = capture();
    readerDirection.current = input.direction ?? null;
    if (input.direction && pageEdge(node, input.direction)) checkScrollBoundary(node, "pointer", input.direction);
  };
  nativeWheelInput.current = (event: globalThis.WheelEvent) => {
    // This gate deduplicates page requests only; never consume reader input.
    pageWheelGate.wheel(event.timeStamp);
    const node = scroll.current;
    if (!node) return;
    if (event.deltaY > 0) {
      readerReachedLatestBottom(node);
      if (!awaitingReaderAtLatestBottom.current && !newer.current && !pageTransaction.active()
        && node.scrollHeight - node.clientHeight - node.scrollTop <= 2)
        pinnedToBottom.current = true;
    }
    scrollCorrection.clear();
    pageAnchor.current = null;
    ++pageCommitGeneration.current;
    if (event.deltaY < 0) {
      openingFollowBottom.current = false;
      pinnedToBottom.current = false;
    }
    // The native listener has already applied this wheel step. Reflow before
    // the browser's scroll event must preserve THIS position, not the last tick.
    restingAnchor.current = pinnedToBottom.current ? null : capture();
    if (event.deltaY !== 0) {
      const direction = event.deltaY < 0 ? "older" : "newer";
      readerDirection.current = direction;
      if (pageEdge(node, direction)) {
        checkScrollBoundary(node, "wheel", direction);
      }
    }
  };
  const pageUp = () => {
    const node = scroll.current;
    if (!node)
      return false;
    pageWheelGate.freshInput();
    scrollCorrection.clear();
    openingFollowBottom.current = false;
    pageAnchor.current = null;
    readerDirection.current = "older";
    node.scrollTop = Math.max(0, node.scrollTop - (layout.current?.viewportSize.clientHeight ?? 0) + 24);
    pinnedToBottom.current = atBottom(node) && !newer.current;
    refreshBottomFade(node);
    if (pageEdge(node, "older"))
      checkScrollBoundary(node, "keyboard", "older");
    return true;
  };
  const pageDown = () => {
    const node = scroll.current;
    if (!node)
      return false;
    pageWheelGate.freshInput();
    scrollCorrection.clear();
    openingFollowBottom.current = false;
    pageAnchor.current = null;
    readerDirection.current = "newer";
    const size = layout.current?.viewportSize;
    node.scrollTop = Math.min(size?.scrollHeight ?? 0, node.scrollTop + (size?.clientHeight ?? 0) - 24);
    readerReachedLatestBottom(node);
    pinnedToBottom.current = !awaitingReaderAtLatestBottom.current && atBottom(node) && !newer.current;
    refreshBottomFade(node);
    if (pageEdge(node, "newer"))
      checkScrollBoundary(node, "keyboard", "newer");
    return true;
  };
  return {
    rows,
    liveRowIds: liveRowIds.current,
    liveTokenIds: liveTokenIds.current,
    windowRevision: windowRevision.current,
    scroll,
    activePane,
    stagedPage,
    stagingScroll,
    hasOlder,
    hasNewer,
    edgeProof,
    pageProgress,
    renderRowId,
    onScroll,
    pageUp,
    pageDown,
    requestPage,
    onScrollEnd: (event: UIEvent<HTMLDivElement>) => checkScrollBoundary(event.currentTarget, "scrollend"),
    retryPage: () => {
      if (pageProgress.phase === "rejected" && pageProgress.direction)
        requestPage(pageProgress.direction, "retry", true);
    },
    captureBeforeRowsCommit: (): ScrollIntent | null => {
      const next2 = intent.current;
      if (next2?.kind === "page")
        return { kind: "page", anchor: capturePage(), tools: captureToolPages() };
      if (!newer.current && !awaitingReaderAtLatestBottom.current && !pageTransaction.active()
        && (pinnedToBottom.current || atRestingBottom(scroll.current)))
        return { kind: "bottom" };
      const anchor = capture();
      return anchor ? { kind: "anchor", anchor } : scroll.current ? { kind: "offset", scrollTop: scroll.current.scrollTop } : next2;
    },
    rowsCommitted: (snapshot: ScrollIntent) => {
      intent.current = snapshot;
    },
    onOverlayResize: () => {
      layout.current?.measureViewport();
      resized.current();
    },
    onScrollKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      const pagingKey = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key);
      if (pagingKey && !event.repeat)
        pageWheelGate.freshInput();
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
        scrollCorrection.clear();
        pageAnchor.current = null;
      }
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || event.key === " " && event.shiftKey) {
        openingFollowBottom.current = false;
        pinnedToBottom.current = false;
      }
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || event.key === " " && event.shiftKey)
        readerDirection.current = "older";
      else if (["ArrowDown", "PageDown", "End"].includes(event.key) || event.key === " ")
        readerDirection.current = "newer";
      const node = event.currentTarget;
      if (event.target === node && readerDirection.current && pageEdge(node, readerDirection.current))
        checkScrollBoundary(node, "keyboard", readerDirection.current);
    },
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      if ((event.target as Element)?.closest?.(".chat-transcript-scrollbar")) return;
      if (event.target === event.currentTarget || "pointerType" in event && event.pointerType === "touch") {
        pageWheelGate.freshInput();
        readerDirection.current = null;
        pointerScrolling.current = true;
        pointerStartTop.current = event.currentTarget.scrollTop;
        scrollCorrection.clear();
      }
    },
    onPointerUp: () => {
      const node = scroll.current;
      if (pointerScrolling.current && node) {
        if (pointerStartTop.current !== null && Math.abs(node.scrollTop - pointerStartTop.current) > 0.5)
          readerReachedLatestBottom(node);
        const following = followBottomAfterScroll(pinnedToBottom.current, newer.current,
          Math.max(0, node.scrollHeight - node.clientHeight), node.scrollTop)
          && !awaitingReaderAtLatestBottom.current && !pageTransaction.active();
        if (!following)
          openingFollowBottom.current = false;
        if (pointerStartTop.current !== null && Math.abs(node.scrollTop - pointerStartTop.current) > 0.5) {
          pinnedToBottom.current = following;
          restingAnchor.current = following ? null : capture();
          previousScrollTop.current = node.scrollTop;
          scrollCorrection.clear();
          pageAnchor.current = null;
          checkScrollBoundary(node, "pointer", readerDirection.current ??
            (node.scrollTop < pointerStartTop.current ? "older" : "newer"));
        }
      }
      pointerScrolling.current = false;
      pointerStartTop.current = null;
    }
  };
}
