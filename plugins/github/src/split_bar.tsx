import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react"

export const SPLIT_DEFAULT_RATIO = 0.5
export const SPLIT_DEFAULT_RIGHT_WIDTH = 260
export const SPLIT_MIN_WIDTH = 180
const RIGHT_MIN_WIDTH = 320

export function constrainSplitWidth(width: number, layoutWidth: number, dividerWidth = 6,
  rightMinWidth = RIGHT_MIN_WIDTH): number {
  const maximum = Math.max(0, layoutWidth - rightMinWidth - dividerWidth)
  return Math.max(Math.min(SPLIT_MIN_WIDTH, maximum), Math.min(maximum, Math.round(width)))
}

export function SplitBar({ rightWidth, onResize, rightMinWidth = RIGHT_MIN_WIDTH }: {
  rightWidth: number
  onResize: (width: number) => void
  rightMinWidth?: number
}) {
  const pointer = useRef<{ id: number; offset: number } | null>(null)
  const frame = useRef(0)
  const pendingWidth = useRef<number | null>(null)
  const separator = useRef<HTMLDivElement>(null)
  const applyWidth = (width: number) => {
    separator.current?.setAttribute("aria-valuenow", String(width))
    onResize(width)
  }
  const flush = () => {
    window.cancelAnimationFrame(frame.current)
    frame.current = 0
    const width = pendingWidth.current
    pendingWidth.current = null
    if (width !== null) applyWidth(width)
  }
  useEffect(() => () => window.cancelAnimationFrame(frame.current), [])
  const size = (element: HTMLDivElement) => {
    const layout = element.parentElement?.getBoundingClientRect()
    if (!layout) return null
    const right = element.parentElement?.querySelector(".github-split-pane--right")?.getBoundingClientRect()
    return right ? { left: layout.left, width: layout.width, leftWidth: right.left - layout.left } : null
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current?.id !== event.pointerId) return
    const layout = size(event.currentTarget)
    if (!layout) return
    // The separator is an overlay: it does not consume six pixels of layout.
    pendingWidth.current = layout.width - constrainSplitWidth(
      event.clientX - pointer.current.offset - layout.left, layout.width, 0, rightMinWidth)
    if (!frame.current) frame.current = window.requestAnimationFrame(flush)
  }
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current?.id !== event.pointerId) return
    pointer.current = null
    flush()
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const layout = size(event.currentTarget)
    if (!layout) return
    const width = layout.leftWidth
    let next: number
    switch (event.key) {
      case "ArrowLeft": next = width - 16; break
      case "ArrowRight": next = width + 16; break
      case "Home": next = SPLIT_MIN_WIDTH; break
      case "End": next = layout.width; break
      default: return
    }
    event.preventDefault()
    applyWidth(layout.width - constrainSplitWidth(next, layout.width, 0, rightMinWidth))
  }
  return <div ref={separator} className="github-split-bar" role="separator" aria-label="Thay đổi độ rộng vùng bên trái"
    aria-orientation="vertical" aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={rightWidth} tabIndex={0} onKeyDown={key}
    onPointerDown={event => {
      if (event.button !== 0) return
      const layout = size(event.currentTarget)
      if (!layout) return
      pointer.current = { id: event.pointerId, offset: event.clientX - layout.left - layout.leftWidth }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.preventDefault()
    }}
    onPointerMove={move} onPointerUp={end} onPointerCancel={end}
    onLostPointerCapture={() => { pointer.current = null; flush() }}/>
}
