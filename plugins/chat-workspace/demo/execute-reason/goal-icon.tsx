import { useEffect, useRef } from "react"
import { sampleFlagMotion } from "./goal-flag-motion.js"

/** Lucide Goal icon (ISC). Source: https://lucide.dev/icons/goal
 * Kept local to this presentation-only demo: goal is not a published
 * @hh/chat-ui-react IconName and does not belong to any native tool.
 *
 * viewBox 0 0 24 24, stroke-width 2. The visible vertical ink bounds
 * are y=1 (flag top at y=2 minus stroke radius 1) and y=23
 * (outer target arc bottom at y=22 plus stroke radius 1).
 */
/** Demo only. The entrance draws the target from its center outward, then
 * lowers the mast and cloth together. Their settled geometry stays fixed;
 * the cloth ripples towards its free tip. Pauses when offscreen, page is hidden,
 * or reduced motion is requested. React does NOT rerender on every frame. */
export function GoalIcon({ animated = false, size = 18, strength = 1, phaseOffset = 0, variant = "flag" }: {
  animated?: boolean; size?: number; strength?: number; phaseOffset?: number
  variant?: "flag" | "phase-arcs"
} = {}) {
  const clothRef = useRef<SVGPathElement>(null)
  const borderRef = useRef<SVGPathElement>(null)
  const shadeRef = useRef<SVGPathElement>(null)
  const sheenRef = useRef<SVGPathElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)

  useEffect(() => {
    if (!animated) return
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)")
    let visible = true
    let frame = 0
    let lastFrameAt = -Infinity
    const render = (seconds: number) => {
      const geometry = sampleFlagMotion(seconds, strength, phaseOffset)
      clothRef.current?.setAttribute("d", geometry.outline)
      borderRef.current?.setAttribute("d", geometry.outline)
      shadeRef.current?.setAttribute("d", geometry.shadow)
      shadeRef.current?.setAttribute("opacity", String(geometry.shadowOpacity))
      sheenRef.current?.setAttribute("d", geometry.highlight)
      sheenRef.current?.setAttribute("opacity", String(geometry.highlightOpacity))
    }
    const tick = (now: number) => {
      if (now - lastFrameAt >= 28) {
        render(now / 1000)
        lastFrameAt = now
      }
      frame = window.requestAnimationFrame(tick)
    }
    const sync = () => {
      window.cancelAnimationFrame(frame)
      frame = 0
      if (motion.matches || document.hidden || !visible) {
        // Freeze at a deterministic relaxed form when reduced motion is active.
        if (motion.matches) render(0)
        return
      }
      frame = window.requestAnimationFrame(tick)
    }
    const observer = typeof IntersectionObserver === "undefined" ? null
      : new IntersectionObserver(entries => {
        visible = entries[0]?.isIntersecting ?? true
        sync()
      }, { threshold: 0 })
    if (svgRef.current) observer?.observe(svgRef.current)
    motion.addEventListener("change", sync)
    document.addEventListener("visibilitychange", sync)
    sync()
    return () => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      motion.removeEventListener("change", sync)
      document.removeEventListener("visibilitychange", sync)
    }
  }, [animated, strength, phaseOffset])

  const initial = sampleFlagMotion(0, strength, phaseOffset)
  return <svg xmlns="http://www.w3.org/2000/svg"
    ref={svgRef}
    width={size} height={size} viewBox="0 0 24 24"
    data-goal-motion={animated ? "fabric" : "static"}
    className={animated ? `goal-flag goal-flag--animated${variant === "phase-arcs" ? " goal-flag--phase-arcs" : ""}` : "goal-flag"}
    fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {animated ? <g className="goal-flag__arrival">
      <path className="goal-flag__pole" d="M12 13V2"/>
      <path ref={clothRef} className="goal-flag__cloth" d={initial.outline}
        fill="currentColor" fillOpacity={size > 24 ? 0.36 : 0.20} stroke="none"/>
      <path ref={shadeRef} className="goal-flag__shadow" d={initial.shadow}
        fill="#0c1017" stroke="none" opacity={initial.shadowOpacity}/>
      <path ref={sheenRef} className="goal-flag__highlight" d={initial.highlight}
        fill="currentColor" stroke="none" opacity={initial.highlightOpacity}/>
      <path ref={borderRef} className="goal-flag__fabric" d={initial.outline}
        strokeWidth={1.55} strokeLinejoin="round" fill="none"/>
    </g> : <path d="M12 13V2l8 4-8 4"/>}
    <g className="goal-flag__orbit goal-flag__orbit--outer">
      <path className="goal-flag__ring goal-flag__ring--outer" pathLength={1} d="M20.561 10.222a9 9 0 1 1-12.55-5.29"/>
    </g>
    <g className="goal-flag__orbit goal-flag__orbit--inner">
      <path className="goal-flag__ring goal-flag__ring--inner" pathLength={1} d="M8.002 9.997a5 5 0 1 0 8.9 2.02"/>
    </g>
  </svg>
}
