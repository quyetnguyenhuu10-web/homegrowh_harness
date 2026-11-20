import { useEffect, useLayoutEffect, useRef } from "react"
import { File, type FileOptions } from "@pierre/diffs/react"

const scrollOptions = {
  theme: "pierre-dark-vibrant", themeType: "dark", disableFileHeader: true, overflow: "scroll",
} satisfies FileOptions<undefined>
const wrapOptions = { ...scrollOptions, overflow: "wrap" } satisfies FileOptions<undefined>

/** Pierre owns code rendering/wrapping; Open File owns the unwrapped horizontal scrollbar. */
export function SourceContent({ path, content, wrap = false, onToggleWrap }: { path: string; content: string; wrap?: boolean; onToggleWrap?: () => void }) {
  const host = useRef<HTMLDivElement>(null)
  const horizontal = useRef<HTMLDivElement>(null)
  const width = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!onToggleWrap) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey ||
        event.repeat || event.defaultPrevented || event.code !== "KeyZ") return
      const element = host.current
      if (!element?.isConnected || element.closest("[hidden], [inert]")) return
      const panel = element.closest(".of-panel")
      const focused = document.activeElement
      if (focused && focused !== document.body && !panel?.contains(focused)) return
      if (focused?.closest("input, textarea, select, [contenteditable]")) return
      event.preventDefault()
      onToggleWrap()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onToggleWrap])
  useLayoutEffect(() => {
    if (wrap && horizontal.current) horizontal.current.hidden = true
  }, [wrap])
  useEffect(() => {
    const file = host.current?.querySelector<HTMLElement>(".of-pierre-code")
    const scrollbar = horizontal.current
    const spacer = width.current
    if (!file || !scrollbar || !spacer) return
    if (wrap) scrollbar.hidden = true
    // Pierre's horizontal scroll owner is [data-code] inside its shadow root,
    // NOT the surrounding pre. Measuring pre makes long lines report zero overflow.
    let code: HTMLElement | null = null
    let frame = 0
    let connectFrame = 0
    let resize: ResizeObserver | undefined
    let mutation: MutationObserver | undefined
    let disposed = false
    const measure = () => {
      frame = 0
      if (!code || disposed) return
      const excess = Math.max(0, code.scrollWidth - code.clientWidth)
      // A hidden bar has clientWidth === 0; always use the actual viewport
      // width so the track spans the full horizontal scrollable distance.
      spacer.style.width = `${Math.max(file.clientWidth, code.clientWidth) + excess}px`
      scrollbar.hidden = wrap || excess <= 1
      if (!scrollbar.hidden && Math.abs(scrollbar.scrollLeft - code.scrollLeft) > 1)
        scrollbar.scrollLeft = code.scrollLeft
    }
    const scheduleMeasure = () => {
      if (!frame && !disposed) frame = requestAnimationFrame(measure)
    }
    const codeScrolled = () => {
      if (!wrap && code && !disposed && Math.abs(scrollbar.scrollLeft - code.scrollLeft) > 1)
        scrollbar.scrollLeft = code.scrollLeft
    }
    const barScrolled = () => {
      if (!wrap && code && !disposed && Math.abs(code.scrollLeft - scrollbar.scrollLeft) > 1)
        code.scrollLeft = scrollbar.scrollLeft
    }
    const wheel = (event: WheelEvent) => {
      if (wrap || !code || code.scrollWidth <= code.clientWidth ||
        Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
      code.scrollLeft += event.deltaX
      event.preventDefault()
    }
    const bindCode = () => {
      const next = file.shadowRoot?.querySelector<HTMLElement>("[data-code]") ?? null
      if (next === code) return
      if (code) {
        code.removeEventListener("scroll", codeScrolled)
        resize?.unobserve(code)
      }
      code = next
      if (code) {
        code.addEventListener("scroll", codeScrolled)
        resize?.observe(code)
      } else scrollbar.hidden = true
      scheduleMeasure()
    }
    const connect = () => {
      if (disposed) return
      const root = file.shadowRoot
      if (!root) { connectFrame = requestAnimationFrame(connect); return }
      connectFrame = 0
      mutation = new MutationObserver(() => { bindCode(); scheduleMeasure() })
      mutation.observe(root, { childList: true, subtree: true, characterData: true })
      bindCode()
    }
    if (typeof ResizeObserver !== "undefined") {
      resize = new ResizeObserver(scheduleMeasure)
      resize.observe(file)
      resize.observe(scrollbar)
    }
    scrollbar.addEventListener("scroll", barScrolled)
    file.addEventListener("wheel", wheel, { passive: false })
    connect()
    return () => {
      disposed = true
      if (frame) cancelAnimationFrame(frame)
      if (connectFrame) cancelAnimationFrame(connectFrame)
      resize?.disconnect(); mutation?.disconnect()
      code?.removeEventListener("scroll", codeScrolled)
      scrollbar.removeEventListener("scroll", barScrolled)
      file.removeEventListener("wheel", wheel)
    }
  }, [path, content, wrap])
  return <div className="of-source-viewport" ref={host} data-word-wrap={wrap}>
    <File className="of-pierre-code" file={{ name: path, contents: content }} options={wrap ? wrapOptions : scrollOptions} disableWorkerPool/>
    <div className="of-source-horizontal" ref={horizontal} hidden aria-label="Cuộn ngang mã nguồn" role="region">
      <div ref={width}/>
    </div>
  </div>
}
