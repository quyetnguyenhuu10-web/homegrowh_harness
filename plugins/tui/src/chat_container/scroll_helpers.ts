import type { ScrollBoxRenderable } from "@opentui/core"

export function scrollMaxTop(scroll: ScrollBoxRenderable | undefined): number {
  if (scroll === undefined) return 0
  const contentHeight = scroll.content.getLayoutNode().getComputedLayout().height
  const viewportHeight = scroll.viewport.getLayoutNode().getComputedLayout().height
  return Math.max(0, contentHeight - viewportHeight)
}

export function atBottom(scroll: ScrollBoxRenderable | undefined): boolean {
  if (scroll === undefined) return true
  const max = scrollMaxTop(scroll)
  return max - scroll.scrollTop <= 1
}

export function atTop(scroll: ScrollBoxRenderable | undefined): boolean {
  return scroll !== undefined && scroll.scrollTop <= 0
}

export function hasVerticalOverflow(scroll: ScrollBoxRenderable | undefined): boolean {
  if (scroll === undefined) return false
  return scrollMaxTop(scroll) > 0
}

export function atScrollableTop(scroll: ScrollBoxRenderable | undefined): boolean {
  return hasVerticalOverflow(scroll) && atTop(scroll)
}

export function atScrollableBottom(scroll: ScrollBoxRenderable | undefined): boolean {
  return hasVerticalOverflow(scroll) && atBottom(scroll)
}

export function scrollBottom(scroll: ScrollBoxRenderable | undefined): void {
  if (scroll === undefined) return
  scroll.scrollTop = scrollMaxTop(scroll)
}
