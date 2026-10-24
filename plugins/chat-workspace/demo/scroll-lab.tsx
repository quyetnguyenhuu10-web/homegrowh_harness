import { useEffect, useRef, useState } from "react"

/** Isolated wheel-input experiment. Transcript rendering, paging and anchors are production code. */
type ScrollProfile = "production" | "native" | "eased"

const profiles: readonly { id: ScrollProfile; label: string; title: string }[] = [
  { id: "production", label: "Production", title: "Wheel tức thì đang dùng trong production" },
  { id: "native", label: "Chromium native", title: "Để Chromium tự xử lý wheel và quán tính" },
  { id: "eased", label: "Easing 140 ms", title: "Thử nội suy scrollTop bằng requestAnimationFrame" },
]

function isNested(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    ".terminal-tool__viewport, .xterm, .tool-group__scroll, .terminal-manager__output, .markdown pre, .markdown table, .user-bubble__content[data-collapsed='true']",
  ))
}

export function ScrollLab() {
  const [profile, setProfile] = useState<ScrollProfile>("production")
  const status = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const viewport = document.querySelector<HTMLDivElement>(".md-demo-chat .chat-transcript")
    const inner = viewport?.querySelector<HTMLElement>(".transcript-inner")
    if (!viewport || !inner) return undefined

    let maximum = 0
    let scrollTarget = viewport.scrollTop
    let easingFrame = 0
    let easingPrevious = 0
    let sampleFrame = 0
    let samplePrevious = 0
    let sampleUntil = 0
    let samplePainted = 0
    let sampleFrames = 0
    let sampleLongFrames = 0
    let sampleElapsed = 0
    let samples = 0

    const updateSize = () => { maximum = Math.max(0, viewport.scrollHeight - viewport.clientHeight) }
    const observer = new ResizeObserver(updateSize)
    observer.observe(viewport)
    observer.observe(inner)
    updateSize()

    const renderMetrics = () => {
      if (!status.current) return
      const rows = viewport.querySelectorAll(".transcript-inner > .transcript-row[data-row-id]").length
      const fps = sampleElapsed ? Math.round(sampleFrames * 1000 / sampleElapsed) : 0
      status.current.textContent = `${rows}/4.000 dòng đang tải · ${fps || "–"} FPS · ${sampleLongFrames} frames >25ms · ${samples} wheel`
    }
    const sample = (now: number) => {
      if (samplePrevious) {
        sampleElapsed += now - samplePrevious
        sampleFrames++
        if (now - samplePrevious > 25) sampleLongFrames++
      }
      samplePrevious = now
      if (now - samplePainted >= 300) { samplePainted = now; renderMetrics() }
      if (now < sampleUntil) sampleFrame = requestAnimationFrame(sample)
      else { sampleFrame = 0; renderMetrics() }
    }
    const beginSample = () => {
      sampleUntil = performance.now() + 650
      if (!sampleFrame) {
        samplePrevious = 0
        sampleFrames = 0
        sampleLongFrames = 0
        sampleElapsed = 0
        sampleFrame = requestAnimationFrame(sample)
      }
    }
    const onObservedWheel = () => { samples++; beginSample() }
    const onObservedScroll = () => { beginSample() }
    viewport.addEventListener("wheel", onObservedWheel, { capture: true, passive: true })
    viewport.addEventListener("scroll", onObservedScroll, { passive: true })

    const ease = (now: number) => {
      const deltaTime = easingPrevious ? Math.min(50, now - easingPrevious) : 16.7
      easingPrevious = now
      const current = viewport.scrollTop
      const remaining = scrollTarget - current
      if (Math.abs(remaining) < 0.5) {
        if (Math.abs(remaining) > 0.01) viewport.scrollTop = scrollTarget
        easingFrame = 0
        easingPrevious = 0
        return
      }
      viewport.scrollTop = current + remaining * (1 - Math.exp(-deltaTime / 38))
      easingFrame = requestAnimationFrame(ease)
    }
    const onTunedWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.deltaY === 0
        || Math.abs(event.deltaX) > Math.abs(event.deltaY) || isNested(event.target)) return
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1)
      // At a paging edge, let the unmodified production handlers request the next page.
      if (delta < 0 && viewport.scrollTop <= 1 || delta > 0 && viewport.scrollTop >= maximum - 1) {
        // Do not let the demo's pending easing compete with production anchor restoration.
        if (easingFrame) cancelAnimationFrame(easingFrame)
        easingFrame = 0
        easingPrevious = 0
        scrollTarget = viewport.scrollTop
        return
      }
      if (!event.cancelable) return
      if (profile === "native") {
        // Stop before production's non-passive wheel listener; don't prevent Chromium's default scroll.
        event.stopImmediatePropagation()
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      // Keep the production transcript/anchor code, tune only the demo's input interpolation.
      if (!easingFrame) scrollTarget = viewport.scrollTop
      scrollTarget = Math.max(0, Math.min(maximum, scrollTarget + delta))
      if (!easingFrame) easingFrame = requestAnimationFrame(ease)
    }
    if (profile !== "production") viewport.addEventListener("wheel", onTunedWheel, { capture: true, passive: false })
    renderMetrics()

    return () => {
      observer.disconnect()
      viewport.removeEventListener("wheel", onObservedWheel, true)
      viewport.removeEventListener("scroll", onObservedScroll)
      if (profile !== "production") viewport.removeEventListener("wheel", onTunedWheel, true)
      if (easingFrame) cancelAnimationFrame(easingFrame)
      if (sampleFrame) cancelAnimationFrame(sampleFrame)
    }
  }, [profile])

  return <header className="md-demo-header md-demo-scroll-lab">
    <strong className="md-demo-title">Scroll lab · 4.000 dòng</strong>
    <div className="md-demo-scroll-profiles" role="group" aria-label="Chế độ cuộn thử nghiệm">
      {profiles.map(option => <button key={option.id} type="button" title={option.title}
        aria-pressed={profile === option.id} onClick={() => setProfile(option.id)}>{option.label}</button>)}
    </div>
    <span className="md-demo-scroll-metrics" ref={status} aria-live="off">120 DOM / 4.000</span>
  </header>
}
