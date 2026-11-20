/**
 * @shared-leaf-reason: One deterministic scroll-follow primitive must be shared
 * by the mounted React ToolGroup and by independent source-bound browser
 * tests/consumers. It owns only one supplied viewport, has no React hooks,
 * global state, native tool lifecycle, or policy outside that viewport.
 * @shared-leaf-alternatives: Co-locating the primitive inside the React
 * ToolGroup Public would make independent consumers import a stateful view;
 * copying the wheel, resize and follower state would drift bottom behavior.
 */
/** Owns only the embedded tool group's scroll position, independent of the chat
 * transcript. Content growth is not a user scroll: never infer a scroll-away
 * merely from the new scrollHeight and the old scrollTop.
 */

import type { ToolGroupViewport } from "./tool_group_follow.contract.js";


const BOTTOM_EPSILON = 1

export function createToolGroupFollower(node: ToolGroupViewport) {
  let following = true
  let pointerActive = false
  let previousTop = node.scrollTop
  let previousMaximum = Math.max(0, node.scrollHeight - node.clientHeight)
  const maximum = () => Math.max(0, node.scrollHeight - node.clientHeight)
  const edges = (end: number) => {
    node.dataset.shadowTop = String(node.scrollTop > BOTTOM_EPSILON)
    node.dataset.shadowBottom = String(end - node.scrollTop > BOTTOM_EPSILON)
  }
  const remember = (end: number) => {
    previousTop = node.scrollTop
    previousMaximum = end
    edges(end)
  }
  return {
    /** Explicit history-page restoration, not live-tail following. */
    restore(scrollTop: number) {
      const end = maximum()
      node.scrollTop = Math.max(0, Math.min(end, scrollTop))
      following = end - node.scrollTop <= BOTTOM_EPSILON
      remember(end)
    },
    /** React commits and ResizeObserver deliveries both use this path. */
    resized() {
      if (node.hidden) return
      const end = maximum()
      if (following && end - node.scrollTop > BOTTOM_EPSILON) node.scrollTop = end
      remember(end)
    },
    scrolled() {
      if (node.hidden) return
      const end = maximum()
      const bottom = end - node.scrollTop <= BOTTOM_EPSILON
      if (bottom) following = true
      else if (pointerActive || node.scrollTop < previousTop - BOTTOM_EPSILON
        || Math.abs(end - previousMaximum) <= BOTTOM_EPSILON
          && Math.abs(node.scrollTop - previousTop) > BOTTOM_EPSILON)
        following = false
      // A scroll event can precede ResizeObserver after a tool grows. It
      // must not unpin an unchanged scrollTop simply because end increased.
      if (following && !bottom) node.scrollTop = end
      remember(end)
    },
    wheel(deltaY: number) {
      if (deltaY < 0 && maximum() > BOTTOM_EPSILON) following = false
    },
    key(key: string) {
      if (maximum() > BOTTOM_EPSILON &&
        (key === "ArrowUp" || key === "PageUp" || key === "Home"))
        following = false
    },
    pointerDown() { pointerActive = true },
    pointerUp() { pointerActive = false },
  }
}
