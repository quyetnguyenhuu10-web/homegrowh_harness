import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  RUNNING_SWEEP_MS, FINISH_SWEEP_MS, runningSweepPlaybackRate,
  finishSweepPlaybackRate, remainingSweepMs,
} from "../../../package/chat-workspace/src/presentation/chat_container/sweep_velocity.js"

const durationMs = 2400
const visibleFraction = 1
const band = 140
const geometry = (width: number, nativeDurationMs = durationMs) =>
  ({ width, band, durationMs: nativeDurationMs, visibleFraction })

test("running and finishing have fixed full-pass times regardless of measured text width", () => {
  expect(RUNNING_SWEEP_MS).toBe(2400)
  expect(FINISH_SWEEP_MS).toBe(550)
  for (const width of [70, 105, 200, 400, 740, 4000]) {
    const value = geometry(width)
    const distance = width + band
    const nativePixelsPerMs = distance / (durationMs * visibleFraction)
    const runningRate = runningSweepPlaybackRate(value)
    const finishingRate = finishSweepPlaybackRate(value)
    expect(distance / (nativePixelsPerMs * runningRate)).toBeCloseTo(RUNNING_SWEEP_MS, 6)
    expect(distance / (nativePixelsPerMs * finishingRate)).toBeCloseTo(FINISH_SWEEP_MS, 6)
  }
})

test("physical velocity changes proportionally with actual heading width, not a fixed px/s", () => {
  const narrow = geometry(105)
  const wide = geometry(740)
  const runNarrowPxS = (narrow.width + band) * 1000 / RUNNING_SWEEP_MS
  const runWidePxS = (wide.width + band) * 1000 / RUNNING_SWEEP_MS
  const finishNarrowPxS = (narrow.width + band) * 1000 / FINISH_SWEEP_MS
  const finishWidePxS = (wide.width + band) * 1000 / FINISH_SWEEP_MS
  expect(runWidePxS).toBeGreaterThan(runNarrowPxS)
  expect(finishWidePxS).toBeGreaterThan(finishNarrowPxS)
  expect(finishSweepPlaybackRate(narrow)).toBeCloseTo(finishSweepPlaybackRate(wide))
  // The old 900 px/s and minimum 1.2x clamp cannot satisfy a fixed duration.
  expect(finishSweepPlaybackRate(geometry(4000))).toBeCloseTo(RUNNING_SWEEP_MS / FINISH_SWEEP_MS)
})

test("different native CSS periods normalize to the same visible travel time", () => {
  for (const nativeDurationMs of [2120, 2400, 3000]) {
    const value = geometry(300, nativeDurationMs)
    const distance = value.width + band
    const baseSpeed = distance / nativeDurationMs
    expect(distance / (baseSpeed * runningSweepPlaybackRate(value))).toBeCloseTo(RUNNING_SWEEP_MS)
    expect(distance / (baseSpeed * finishSweepPlaybackRate(value))).toBeCloseTo(FINISH_SWEEP_MS)
  }
})

test("completion preserves the running gradient's exact phase, completing only the remaining fraction", () => {
  const finishRate = finishSweepPlaybackRate(geometry(340))
  expect(remainingSweepMs(0, durationMs, visibleFraction, finishRate)).toBeCloseTo(FINISH_SWEEP_MS)
  expect(remainingSweepMs(durationMs / 2, durationMs, visibleFraction, finishRate))
    .toBeCloseTo(FINISH_SWEEP_MS / 2)
  expect(remainingSweepMs(durationMs - 100, durationMs, visibleFraction, finishRate))
    .toBeCloseTo(100 / finishRate)
  expect(remainingSweepMs(durationMs + 600, durationMs, visibleFraction, finishRate))
    .toBeCloseTo(FINISH_SWEEP_MS * 0.75)
  expect(remainingSweepMs(Number.NaN, durationMs, visibleFraction, finishRate)).toBe(0)
})

test("Thinking shares the exact tool gradient, geometry timing and finish-phase continuation", () => {
  const root = join(import.meta.dir, "../../../package/chat-workspace/src/presentation")
  const thinking = readFileSync(join(root, "status_response/thinking.tsx"), "utf8")
  const css = readFileSync(join(root, "tools/styles.css"), "utf8")
  const oldCss = readFileSync(join(root, "status_response/thinking.css"), "utf8")
  expect(thinking).toContain('className="chat-thinking tool-sweep"')
  expect(thinking).toContain('data-tool-sweep={sweepVisible ? "active" : undefined}')
  expect(thinking).toContain('entry.animationName === "tool-heading-sweep"')
  expect(thinking).toContain("getBoundingClientRect().width")
  expect(thinking).toContain("runningSweepPlaybackRate(geometry)")
  expect(thinking).toContain("finishSweepPlaybackRate(geometry)")
  expect(thinking).toContain("remainingSweepMs(animation.currentTime")
  expect(thinking).toContain("animation.updatePlaybackRate(speed)")
  expect(thinking).toContain("animationiteration")
  expect(thinking).toContain("clearTimeout(fallback)")
  expect(css).toContain(".chat-thinking__title")
  expect(oldCss).not.toContain("thinking-text-scan")
})

test("animation scans real text width without a dead interval and retains mounted CSS animation", () => {
  const css = readFileSync(join(import.meta.dir, "../../../package/chat-workspace/src/presentation/tools/styles.css"), "utf8")
  const summaryCss = readFileSync(join(import.meta.dir, "../../../package/chat-workspace/src/presentation/tools/summary/styles.css"), "utf8")
  const cancelCss = readFileSync(join(import.meta.dir, "../../../package/chat-workspace/src/presentation/tools/cancel/styles.css"), "utf8")
  expect(css).toMatch(/\.read-tool__heading \{[^}]*flex: 0 1 auto;[^}]*width: fit-content;/s)
  expect(css).toMatch(/\.tool-heading__primary \{[^}]*width: fit-content;/s)
  expect(css).toContain("--tool-sweep-pass: 2.4s")
  expect(css).toContain("100% { background-position: calc(100% + var(--tool-sweep-band))")
  expect(css).not.toContain("76%, 100%")
  expect(summaryCss).toContain("--tool-sweep-pass, 2.4s")
  expect(css).toContain(".cancel-tool__text")
  expect(cancelCss).not.toContain("cancel-text-scan")
  expect(cancelCss).not.toContain("animation:")
  const renderer = readFileSync(join(import.meta.dir, "../../../package/chat-workspace/src/presentation/chat_container/render_tool_row.tsx"), "utf8")
  expect(renderer).toContain("getBoundingClientRect().width")
  expect(renderer).toContain("runningSweepPlaybackRate(geometry.values)")
  expect(renderer).toContain("finishSweepPlaybackRate(geometry.values)")
  expect(renderer).toContain("remainingSweepMs(animation.currentTime")
  expect(renderer).toContain("animation.updatePlaybackRate(speed)")
  expect(renderer).not.toContain("RUNNING_SWEEP_PIXELS_PER_SECOND")
  expect(renderer).not.toContain("FINISH_SWEEP_PIXELS_PER_SECOND")
})
