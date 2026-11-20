// @shared-leaf-reason: The public geometry compatibility entry and independent
// extension tab renderer must use the identical pure angle/path implementation.
// @shared-leaf-alternatives: Duplicating the arc math risks divergent phases;
// injecting geometry through the tab factory changes its public signature.
/** Geometry of Chromium's classic tab throbber.
 *  Based on ui/gfx/paint_throbber.cc: a rotating arc with an eased
 *  270-degree sweep and a phase-compensating quarter-turn each 1333ms.
 *  Deterministic geometry only; the Host tab owner drives animation frames.
 */
const ARC_MS = 2000 / 3
const ROTATION_MS = 1568
const MAX_SWEEP = 270
const MIN_SWEEP = 5

// cubic-bezier(.4,0,.2,1): invert its x coordinate, then evaluate y.
function easeArc(progress: number): number {
  if (progress <= 0) return 0
  if (progress >= 1) return 1
  let low = 0
  let high = 1
  for (let index = 0; index < 15; index++) {
    const t = (low + high) / 2
    const x = 1.2 * (1 - t) ** 2 * t + 0.6 * (1 - t) * t ** 2 + t ** 3
    if (x < progress) low = t
    else high = t
  }
  const t = (low + high) / 2
  return t * t * (3 - 2 * t)
}

export function tabThrobberAngles(elapsedMs: number): { start: number; sweep: number } {
  const elapsed = Math.max(0, elapsedMs)
  const ratio = elapsed / ARC_MS
  const frame = Math.floor(ratio)
  const phase = ratio - frame
  let sweep = MAX_SWEEP * easeArc(phase)
  if (frame % 2 === 0) sweep -= MAX_SWEEP
  let start = 270 + elapsed / ROTATION_MS * 360 + (Math.floor(frame / 2) % 4) * MAX_SWEEP
  // Chromium keeps at least 5 degrees of stroke visible while the
  // signed sweep passes through zero at the half-cycle boundary.
  if (sweep >= 0 && sweep < MIN_SWEEP) {
    start -= MIN_SWEEP - sweep
    sweep = MIN_SWEEP
  } else if (sweep <= 0 && sweep > -MIN_SWEEP) {
    start += -MIN_SWEEP - sweep
    sweep = -MIN_SWEEP
  }
  return { start, sweep }
}

/** SVG arc matching the Skia start angle and signed sweep. */
export function tabThrobberPath(elapsedMs: number): string {
  const { start, sweep } = tabThrobberAngles(elapsedMs)
  const point = (angle: number) => {
    const radians = angle * Math.PI / 180
    return [8 + 6 * Math.cos(radians), 8 + 6 * Math.sin(radians)]
      .map(value => value.toFixed(3)).join(" ")
  }
  const startPoint = point(start)
  const endPoint = point(start + sweep)
  return `M ${startPoint} A 6 6 0 ${Math.abs(sweep) > 180 ? 1 : 0} ${sweep > 0 ? 1 : 0} ${endPoint}`
}
