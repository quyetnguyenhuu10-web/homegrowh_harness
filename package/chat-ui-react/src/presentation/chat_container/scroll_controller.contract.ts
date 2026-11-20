/** Declaration-only contract extracted from scroll_controller.ts. Runtime APIs remain in their original owner. */

import type { ChatRenderBuffer, ChatRequestBuffer, ChatPageDirection } from "./types.contract.js";
import type { PageAnchor, PageAnchorBox } from "./page_anchor.contract.js";
import type { ScrollbarReaderInput } from "./scrollbar_input.contract.js";
import type { PageTransaction } from "./page_transaction.contract.js";

export type ChatScrollOptions = {
  renderBuffer: ChatRenderBuffer;
  requestBuffer?: ChatRequestBuffer;
  scrollMode?: "tui";
  transcriptLoading?: boolean;
  monotonicMinHeight?: boolean;
};

/**
 * Exact operations owned by the independently tested geometry, wheel and page
 * utilities. The public ChatContainer composes them into the single scroll hook;
 * its state/DOM owner does not import sibling implementations or their state.
 */
export type ChatScrollMechanics = {
  createPageTransaction(latch: {
    claim(direction: ChatPageDirection, boundary: string | undefined): boolean
    mounted(oldest: string | undefined, newest: string | undefined): void
    left(direction: ChatPageDirection): void
    rejected(direction: ChatPageDirection): void
  }): PageTransaction
  createPageWheelGate(): {
    phase(): "ready" | "loading" | "settling"
    holdsRequests(): boolean
    wheel(at: number): boolean
    request(): void
    settled(at: number): void
    freshInput(): boolean
  }
  createMonotonicHeight(content: Pick<HTMLElement, "scrollHeight" | "style">): {
    capture(): void; reset(): void
  }
  createTranscriptLayout(viewport: HTMLElement, inner: HTMLElement, onResize: () => void): {
    geometry: {
      anchor(scrollTop: number): { id: string; offset: number } | null
      top(id: string): number | undefined
    }
    viewportSize: Readonly<{ clientHeight: number; scrollHeight: number; maximum: number }>
    measureViewport(): void
    element(id: string): HTMLElement | undefined
    sync(rows: readonly HTMLElement[]): void
    dispose(): void
  }
  attachInstantWheelScroll(viewport: HTMLDivElement,
    size: () => { clientHeight: number; maximum: number },
    onTranscriptWheel?: (event: WheelEvent) => void, surface?: HTMLElement): () => void
  attachScrollbarInput(viewport: HTMLDivElement, surface: HTMLElement,
    size: () => { clientHeight: number; scrollHeight: number; maximum: number },
    input: (event: ScrollbarReaderInput) => void): () => void
  insideNestedScroller(viewport: HTMLElement, target: EventTarget | null, deltaY?: number): boolean
  scrollEdgeReached(scrollTop: number, maximum: number, direction: ChatPageDirection): boolean
  createPageBoundaryLatch(): {
    claim(direction: ChatPageDirection, boundary: string | undefined): boolean
    mounted(oldest: string | undefined, newest: string | undefined): void
    left(direction: ChatPageDirection): void
    rejected(direction: ChatPageDirection): void
  }
  capturePageAnchor(boxes: readonly PageAnchorBox[], viewportHeight: number,
    scrollTop: number): PageAnchor | null
  pageAnchorTarget(anchor: PageAnchor | null, top: (id: string) => number | undefined,
    scrollTop: number, maximum: number): number | null
  createScrollCorrectionTracker(): {
    record(top: number): void; clear(): void; matches(top: number): boolean
  }
}
