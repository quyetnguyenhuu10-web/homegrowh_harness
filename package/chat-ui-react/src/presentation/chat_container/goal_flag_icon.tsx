import { useEffect, useRef } from "react"
import { sampleFlagMotion } from "./goal_flag_motion.js"

/** Lucide Goal icon (ISC). Source: https://lucide.dev/icons/goal
 * Static form preserves production's original paths, visual bounds and
 * currentColor. The live form uses the approved wave-on-fabric demo geometry.
 *
 * viewBox 0 0 24 24, stroke-width 2. The visible vertical ink bounds
 * are y=1 (flag top at y=2 minus stroke radius 1) and y=23
 * (outer target arc bottom at y=22 plus stroke radius 1).
 */
/** The ring and mast remain Lucide-exact; a small parametric cloth
 * surface ripples towards its free tip. Pauses when offscreen, page is hidden,
 * or reduced motion is requested. React does NOT rerender on every frame. */
export function GoalFlagIcon({ animated = false, size = 18, strength = 1, phaseOffset = 0 }: {
  animated?: boolean; size?: number; strength?: number; phaseOffset?: number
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
      shadeRef.current?.setAttribute("opacity", String(geometry.shadowOpacity * 0.32))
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

  // Historical/static statuses keep the exact Lucide path and pay no cloth
  // simulation cost. At most one visible status is permitted to be animated.
  const initial = animated ? sampleFlagMotion(0, strength, phaseOffset) : null
  return <svg xmlns="http://www.w3.org/2000/svg"
    ref={svgRef}
    width={size} height={size} viewBox="0 0 24 24"
    data-goal-motion={animated ? "fabric" : "static"}
    className={animated ? "goal-flag goal-flag--animated" : "goal-flag"}
    fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {animated ? <>
      <path className="goal-flag__pole" d="M12 13V2"/>
      <path ref={clothRef} className="goal-flag__cloth" d={initial!.outline}
        fill="currentColor" fillOpacity={size > 24 ? 0.36 : 0.20} stroke="none"/>
      <path ref={shadeRef} className="goal-flag__shadow" d={initial!.shadow}
        fill="currentColor" stroke="none" opacity={initial!.shadowOpacity * 0.32}/>
      <path ref={sheenRef} className="goal-flag__highlight" d={initial!.highlight}
        fill="currentColor" stroke="none" opacity={initial!.highlightOpacity}/>
      <path ref={borderRef} className="goal-flag__fabric" d={initial!.outline}
        strokeWidth={1.55} strokeLinejoin="round" fill="none"/>
    </> : <path d="M12 13V2l8 4-8 4"/>}
    <path d="M20.561 10.222a9 9 0 1 1-12.55-5.29"/>
    <path d="M8.002 9.997a5 5 0 1 0 8.9 2.02"/>
  </svg>
}
