import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  finishSweepPlaybackRate, remainingSweepMs,
} from "../src/chat_container/sweep_velocity.js"

const durationMs = 3000
const visibleFraction = 0.76
const band = 140

test("completion multiplier is based on actual Edit/Read heading length, not a fixed 5x", () => {
  const narrow = { width: 105, band, durationMs, visibleFraction }
  const wide = { width: 740, band, durationMs, visibleFraction }
  const narrowFinish = finishSweepPlaybackRate(narrow)
  const wideFinish = finishSweepPlaybackRate(wide)

  // Running stays at CSS playback 1; the finishing *multiplier* varies by
  // measured length. The shorter heading needs a larger factor.
  expect(narrowFinish).toBeGreaterThan(wideFinish)
  expect(narrowFinish).toBeGreaterThan(5)
  expect(wideFinish).toBeGreaterThanOrEqual(1.2)
  expect(narrowFinish).not.toBeCloseTo(wideFinish)

  const phase = 600
  expect(remainingSweepMs(phase, durationMs, visibleFraction, narrowFinish))
    .toBeLessThan(remainingSweepMs(phase, durationMs, visibleFraction, 1))
  expect(remainingSweepMs(phase, durationMs, visibleFraction, wideFinish))
    .toBeGreaterThan(remainingSweepMs(phase, durationMs, visibleFraction, narrowFinish))
})

test("finishing sweep has stable physical velocity across actual heading lengths", () => {
  for (const width of [105, 200, 300, 400, 530, 700]) {
    const rate = finishSweepPlaybackRate({ width, band, durationMs, visibleFraction })
    const velocity = (width + band) * rate / (durationMs * visibleFraction / 1000)
    expect(velocity).toBeCloseTo(900, 6)
  }
  // A very long title retains a minimum accelerated multiplier.
  expect(finishSweepPlaybackRate({ width: 4000, band, durationMs, visibleFraction })).toBe(1.2)
})

test("finish preserves current sweep phase and stops after the final visible edge", () => {
  const geometry = { width: 340, band, durationMs, visibleFraction }
  const rate = finishSweepPlaybackRate(geometry)
  const edgeMs = durationMs * visibleFraction
  expect(remainingSweepMs(0, durationMs, visibleFraction, rate)).toBeGreaterThan(0)
  expect(remainingSweepMs(edgeMs - 100, durationMs, visibleFraction, rate))
    .toBeCloseTo(100 / rate)
  expect(remainingSweepMs(edgeMs, durationMs, visibleFraction, rate)).toBe(0)
  expect(remainingSweepMs(edgeMs + 200, durationMs, visibleFraction, rate)).toBe(0)
  expect(remainingSweepMs(durationMs + 500, durationMs, visibleFraction, rate))
    .toBeCloseTo((edgeMs - 500) / rate)
})

test("animated heading width is text-constrained for ordinary tools, not full-row width", () => {
  const css = readFileSync(join(import.meta.dir, "../src/tools/styles.css"), "utf8")
  expect(css).toMatch(/\.read-tool__heading \{[^}]*flex: 0 1 auto;[^}]*width: fit-content;/s)
  expect(css).toMatch(/\.tool-heading__primary \{[^}]*width: fit-content;/s)
  const renderer = readFileSync(join(import.meta.dir, "../src/chat_container/render_tool_row.tsx"), "utf8")
  expect(renderer).toContain("finishSweepPlaybackRate(geometry.values)")
  expect(renderer).not.toContain("RUNNING_SWEEP_PIXELS_PER_SECOND")
  expect(renderer).not.toContain("FINISH_SWEEP_PIXELS_PER_SECOND")
  expect(renderer).toContain("animation.updatePlaybackRate")
  expect(renderer).not.toContain("new ResizeObserver(calibrate)")
})
