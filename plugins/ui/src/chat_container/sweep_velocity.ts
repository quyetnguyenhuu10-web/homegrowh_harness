/** Completion speed depends on the heading's actual travel distance, not a
 * fixed multiple of the running animation. The normal CSS animation keeps
 * its own cadence until the tool completes.
 */
const FINISH_TRAVEL_PIXELS_PER_SECOND = 900
const MIN_FINISH_PLAYBACK_RATE = 1.2

export type SweepGeometry = {
  width: number
  band: number
  durationMs: number
  visibleFraction: number
  distanceScale?: number
}

export function finishSweepPlaybackRate(geometry: SweepGeometry): number {
  const { width, band, durationMs, visibleFraction, distanceScale = 1 } = geometry
  // CSS background-position: 100% aligns the image's right edge to the
  // element's right edge. Adding +band puts its LEFT edge at element width.
  // From -band to +width, the travelled distance is width + band (not 2*band).
  const distance = (width + band) * distanceScale
  if (!Number.isFinite(distance) || distance <= 0 || !Number.isFinite(durationMs)
    || durationMs <= 0 || !Number.isFinite(visibleFraction) || visibleFraction <= 0
    || !Number.isFinite(distanceScale) || distanceScale <= 0) return MIN_FINISH_PLAYBACK_RATE
  // A short Edit needs a larger multiplier than a long Read. The minimum
  // guarantees acceleration even for headings wider than the viewport.
  return Math.max(MIN_FINISH_PLAYBACK_RATE,
    FINISH_TRAVEL_PIXELS_PER_SECOND * durationMs * visibleFraction / (1000 * distance))
}

/** The 24% dwell after a heading sweep is offscreen; it is not another pass. */
export function remainingSweepMs(
  currentTimeMs: number, durationMs: number, visibleFraction: number, playbackRate: number,
): number {
  if (!Number.isFinite(currentTimeMs) || !Number.isFinite(durationMs)
    || durationMs <= 0 || !Number.isFinite(playbackRate) || playbackRate <= 0) return 0
  const phase = ((currentTimeMs % durationMs) + durationMs) % durationMs
  return Math.max(0, durationMs * visibleFraction - phase) / playbackRate
}
