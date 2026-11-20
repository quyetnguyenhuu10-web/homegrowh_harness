import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react"
/** Presentation only: separators always face right, never expand/collapse. */
export function Breadcrumb({ path, className = "", fileIcon }: { path: string; className?: string; fileIcon?: ReactNode }) {
  const scroll = useRef<HTMLSpanElement>(null)
  const parts = path.replace(/\\/gu, "/").split("/").filter(Boolean)
  useEffect(() => {
    const element = scroll.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      // A vertical mouse wheel scrolls the horizontal native breadcrumb viewport.
      // Keep trackpad horizontal gestures, zoom shortcuts and outer scrolling native.
      if (event.ctrlKey || event.metaKey || event.deltaX !== 0 || event.deltaY === 0) return
      const max = element.scrollWidth - element.clientWidth
      if (max <= 0) return
      const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? element.clientWidth : 1
      const next = Math.max(0, Math.min(max, element.scrollLeft + event.deltaY * unit))
      if (next === element.scrollLeft) return
      element.scrollLeft = next
      event.preventDefault()
    }
    element.addEventListener("wheel", onWheel, { passive: false })
    return () => element.removeEventListener("wheel", onWheel)
  }, [])
  useLayoutEffect(() => {
    // A newly selected file should remain visible at the end of a long path.
    if (scroll.current) scroll.current.scrollLeft = scroll.current.scrollWidth
  }, [path])
  return <span ref={scroll} className={`of-breadcrumb ${className}`} title={path} tabIndex={0} aria-label="Đường dẫn" data-no-i18n>
    {parts.map((part, index) => <span className={`of-crumb${fileIcon ? index === parts.length - 1 ? " of-crumb--file" : " of-crumb--ancestor" : ""}`} key={`${index}:${part}`}> 
      {index > 0 && <svg className="of-crumb-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>}
      {fileIcon && index === parts.length - 1 && fileIcon}
      <span>{part}</span>
    </span>)}
  </span>
}
