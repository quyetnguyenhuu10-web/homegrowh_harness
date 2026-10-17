import { useRef, type KeyboardEvent, type PointerEvent } from "react"

export const NAVIGATION_DEFAULT_WIDTH = 280
export const NAVIGATION_MIN_WIDTH = 180
export const NAVIGATION_MAX_WIDTH = 520
const CHAT_MIN_WIDTH = 320

/** Size policy for the visual divider; the caller owns the selected width. */
export function constrainNavigationWidth(width: number, layoutWidth: number, dividerWidth = 6): number {
  const maximum = Math.max(NAVIGATION_MIN_WIDTH,
    Math.min(NAVIGATION_MAX_WIDTH, layoutWidth - CHAT_MIN_WIDTH - dividerWidth))
  return Math.max(NAVIGATION_MIN_WIDTH, Math.min(maximum, Math.round(width)))
}

export function NavigationSplitBar({ width, onResize }: {
  width: number
  onResize: (width: number) => void
}) {
  const pointer = useRef<number | null>(null)
  const size = (element: HTMLDivElement) => {
    const layout = element.parentElement?.getBoundingClientRect()
    if (!layout) return null
    return { left: layout.left, width: layout.width, divider: element.getBoundingClientRect().width }
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== event.pointerId) return
    const layout = size(event.currentTarget)
    if (layout) onResize(constrainNavigationWidth(event.clientX - layout.left, layout.width, layout.divider))
  }
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== event.pointerId) return
    pointer.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const layout = size(event.currentTarget)
    if (!layout) return
    let next: number
    switch (event.key) {
      case "ArrowLeft": next = width - 16; break
      case "ArrowRight": next = width + 16; break
      case "Home": next = NAVIGATION_MIN_WIDTH; break
      case "End": next = NAVIGATION_MAX_WIDTH; break
      default: return
    }
    event.preventDefault()
    onResize(constrainNavigationWidth(next, layout.width, layout.divider))
  }
  return <div className="hh-navigation-split" role="separator" aria-label="Thay đổi độ rộng thanh điều hướng"
    aria-orientation="vertical" aria-valuemin={NAVIGATION_MIN_WIDTH} aria-valuemax={NAVIGATION_MAX_WIDTH}
    aria-valuenow={width} tabIndex={0} onKeyDown={key}
    onPointerDown={event => {
      if (event.button !== 0) return
      pointer.current = event.pointerId
      event.currentTarget.setPointerCapture(event.pointerId)
      event.preventDefault()
    }}
    onPointerMove={move} onPointerUp={end} onPointerCancel={end}
    onLostPointerCapture={() => { pointer.current = null }}/>
}
