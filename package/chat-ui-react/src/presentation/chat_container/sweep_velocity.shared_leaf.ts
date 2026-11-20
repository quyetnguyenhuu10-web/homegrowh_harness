/**
 * @shared-leaf-reason: Independent thinking and tool status surfaces use one
 * pure distance/time projection to keep their sweep animation phases identical.
 * @shared-leaf-alternatives: Duplicating sweep math in two renderers allows
 * status animation drift; injecting renderer-specific callbacks leaks UI roles.
 */
/** Full *visible* edge-to-edge sweep times. A short heading moves fewer px/s
 * and a long heading moves more px/s, but each completes one pass in exactly
 * the same time. Completion continues from the running animation's phase.
 */

import type { SweepGeometry } from "./sweep_velocity.contract.js";
export const RUNNING_SWEEP_MS = 2400
export const FINISH_SWEEP_MS = 550

export type { SweepGeometry } from "./sweep_velocity.contract.js";

/** The CSS keyframes cover a measured physical distance, but their duration
 * is independent of the rendered text width. Set a relative playback rate so
 * desired velocity = measured distance / fixed full-pass time.
 *
 * The distance cancels algebraically. Keeping the measured terms explicit
 * documents and verifies that both phases adapt their px/s to real width,
 * including clipped long headings, summary, and cancel text.
 */
export function sweepPlaybackRate(geometry: SweepGeometry, fullPassMs: number): number {
  const { width, band, durationMs, visibleFraction } = geometry
  const distance = width + band
  const cssPassMs = durationMs * visibleFraction
  if (!Number.isFinite(distance) || distance <= 0 || !Number.isFinite(cssPassMs)
    || cssPassMs <= 0 || !Number.isFinite(fullPassMs) || fullPassMs <= 0) return 1
  const desiredPixelsPerMs = distance / fullPassMs
  const cssPixelsPerMs = distance / cssPassMs
  return desiredPixelsPerMs / cssPixelsPerMs
}

export const runningSweepPlaybackRate = (geometry: SweepGeometry): number =>
  sweepPlaybackRate(geometry, RUNNING_SWEEP_MS)

export const finishSweepPlaybackRate = (geometry: SweepGeometry): number =>
  sweepPlaybackRate(geometry, FINISH_SWEEP_MS)

/** Remaining fraction of the current CSS pass, including after many loops.
 * No restart or new animation is needed when an in-flight tool completes. */
export function remainingSweepMs(
  currentTimeMs: number, durationMs: number, visibleFraction: number, playbackRate: number,
): number {
  if (!Number.isFinite(currentTimeMs) || !Number.isFinite(durationMs)
    || durationMs <= 0 || !Number.isFinite(playbackRate) || playbackRate <= 0) return 0
  const phase = ((currentTimeMs % durationMs) + durationMs) % durationMs
  return Math.max(0, durationMs * visibleFraction - phase) / playbackRate
}
