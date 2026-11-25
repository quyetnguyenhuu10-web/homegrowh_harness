import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { batches, toolCounts } from "./fixture.ts"
import { sampleFlagMotion, FLAG_BASE_PERIOD_SECONDS } from "./goal-flag-motion.ts"
import {
  FIRST_TOOL_MS, TOOL_RESULT_DELAY_MS, TOOL_START_INTERVAL_MS,
  describeTool, scheduleToolStream, streamEndMs,
} from "./stream-simulation.ts"

test("SDK Execute statusMessage demo has three parents but only two distinct activity statuses", () => {
  assert.equal(batches.length, 3)
  assert.deepEqual(batches.map(batch => batch.children.length), [2, 3, 1])
  assert.equal(new Set(batches.map(batch => batch.statusMessage)).size, 2)
  assert.equal(batches[0].statusMessage, batches[2].statusMessage)
  assert.deepEqual(toolCounts(batches), [
    { name: "read", count: 3 },
    { name: "grep", count: 1 },
    { name: "write", count: 1 },
    { name: "shell", count: 1 },
  ])
  const ids = batches.flatMap(batch => [batch.id, ...batch.children.map(child => child.id)])
  assert.equal(new Set(ids).size, ids.length, "Each parent/child needs its own demo identity")
  assert.ok(batches.every(batch => batch.statusMessage.trim() && batch.children.length > 0))
})

test("Lucide Goal interrupts the rail 8px beyond the painted stroke, not the SVG box", () => {
  const icon = readFileSync(new URL("./goal-icon.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const demo = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.match(icon, /M12 13V2l8 4-8 4/, "Official Goal flag path")
  assert.match(icon, /M20\.561 10\.222a9 9 0 1 1-12\.55-5\.29/, "Official Goal outer arc")
  assert.match(icon, /strokeWidth=\{2\}/, "Ink bounds include half the stroke width")
  assert.match(css, /top: calc\(var\(--goal-size\) \* 0\.0416666667 - 8px\)/,
    "The rail stops 8px above the painted top at viewBox y=1")
  assert.match(css, /height: calc\(var\(--goal-size\) \* 0\.9166666667 \+ 16px\)/,
    "The rail resumes 8px below the painted bottom at viewBox y=23")
  assert.match(css, /--reason-rail-top: 45\.4875px;\s*--reason-rail-bottom: 8px;/)
  assert.match(css, /\.reason-demo__reasons::before \{[^}]*top: var\(--reason-rail-top\);\s*left: 8px;/,
    "The main rail starts below the first Goal and ends at the last child tool")
  assert.match(css, /\.reason-demo__reasons:empty::before \{ display: none; \}/,
    "No rail is shown before the first streamed tool")
  assert.match(css, /\.reason-demo__children \{ margin: 0; padding: 1px 0 3px; border: 0; \}/,
    "No extra gap between reason and children")
  assert.match(css, /left: -23px/, "An 18px Goal is centered on the main rail")
  assert.match(icon, /animated = false, size = 18/, "Goal defaults to the original 18px SDK icon size")
  assert.match(icon, /width=\{size\} height=\{size\}/, "Goal supports a larger comparison preview")
  assert.match(css, /\.hh-chat-container\.reason-demo__sdk-scope \{ --tool-header-text-size: 14\.5px;/,
    "SDK statistics and tool headers use 14.5px within the demo")
  assert.match(css, /\.reason-demo__reason-text \{[^}]*font-size: 14\.5px;/,
    "Reason text uses the same 14.5px font size")
  assert.match(css, /top: 11\.2375px;/, "Goal stays centered with the resized reason text")
  assert.match(demo, /<span className="reason-demo__goal-marker"/)
  assert.doesNotMatch(demo, /name="compass"/)
})

test("Goal fabric motion keeps an exact mast attachment, travelling folds and motion-safe playback", () => {
  const icon = readFileSync(new URL("./goal-icon.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const demo = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.match(icon, /className="goal-flag__pole" d="M12 13V2"/,
    "The pole retains its exact geometry while the cloth changes shape")
  assert.match(icon, /className="goal-flag__fabric"/)
  assert.match(icon, /className="goal-flag__shadow"/)
  assert.match(icon, /className="goal-flag__highlight"/)
  assert.match(icon, /ref=\{clothRef\}/)
  assert.match(icon, /sampleFlagMotion\(seconds, strength, phaseOffset\)/)
  assert.match(icon, /M12 13V2l8 4-8 4/, "The official static Lucide Goal stays available")
  assert.match(icon, /M20\.561 10\.222a9 9 0 1 1-12\.55-5\.29/,
    "Target rings retain their exact settled paths")
  assert.match(icon, /window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)/)
  assert.match(icon, /new IntersectionObserver/)
  assert.match(icon, /document\.hidden/)
  assert.match(icon, /window\.requestAnimationFrame\(tick\)/)
  assert.match(icon, /window\.cancelAnimationFrame\(frame\)/)
  assert.doesNotMatch(css, /@keyframes goal-flag-soft-wind/,
    "The previous four-keyframe outline morph must not compete with the wave simulation")
  assert.match(demo, /const \[flagMotion, setFlagMotion\] = useState\(true\)/)
  assert.match(demo, /const \[windStrength, setWindStrength\] = useState\(1\)/)
  assert.match(demo, /checked=\{flagMotion\} onChange=\{event => setFlagMotion\(event\.target\.checked\)\}/)
  assert.match(demo, /windStrength=\{windStrength\} phaseOffset=\{index \* 1\.27\}/)
  assert.doesNotMatch(css, /\.execute-reason-marker/,
    "A demo must not change the production Goal presentation CSS")
})

test("Goal enters once: target draws inside out and the whole flag fades down", () => {
  const icon = readFileSync(new URL("./goal-icon.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const demo = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.match(icon, /<g className="goal-flag__arrival">[\s\S]*?goal-flag__pole[\s\S]*?goal-flag__fabric[\s\S]*?<\/g>/)
  assert.match(icon, /goal-flag__ring--outer" pathLength=\{1\}/)
  assert.match(icon, /goal-flag__ring--inner" pathLength=\{1\}/)
  assert.match(css, /transform-origin: 50% 54\.1666667%/)
  assert.match(css, /goal-flag__ring--outer \{ animation-delay: 170ms; \}/)
  assert.match(css, /from \{ stroke-dashoffset: 1; opacity: 0; transform: scale\(\.18\); \}/)
  assert.match(css, /to \{ stroke-dashoffset: 0; opacity: 1; transform: scale\(1\); \}/)
  assert.match(css, /from \{ opacity: 0; transform: translateY\(-12px\); \}/)
  assert.match(css, /to \{ opacity: 1; transform: translateY\(0\); \}/)
  assert.match(css, /goal-flag__arrival \{ animation: none; stroke-dasharray: none; \}/)
  assert.match(demo, /<GoalIcon key=\{stream.playbackId\}/)
})

test("Stream rail follows measured content height with an eased, interruptible extension", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const demo = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.match(demo, /new ResizeObserver\(resize\)/)
  assert.match(demo, /Math\.max\(0, reasons\.getBoundingClientRect\(\)\.height - top - bottom\)/)
  assert.match(demo, /observer\.disconnect\(\)/)
  assert.match(css, /--reason-rail-height: 0px/)
  assert.match(css, /height: var\(--reason-rail-height\)/)
  assert.match(css, /transition: height 380ms cubic-bezier\(\.42,0,\.34,1\)/)
  assert.match(css, /\.reason-demo__reasons\[data-motion="off"\]::before \{ transition: none; \}/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.reason-demo__reasons::before \{ transition: none; \}/)
})

test("Phase-arc preview rotates independent rings without overriding their entrance", () => {
  const icon = readFileSync(new URL("./goal-icon.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const demo = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.match(icon, /variant\?: "flag" \| "phase-arcs"/)
  assert.match(icon, /goal-flag__orbit--outer">\s*<path className="goal-flag__ring goal-flag__ring--outer"/)
  assert.match(icon, /goal-flag__orbit--inner">\s*<path className="goal-flag__ring goal-flag__ring--inner"/)
  assert.match(css, /goal-flag__orbit--inner \{\s*animation: goal-arc-orbit-a 3\.6s linear infinite;/)
  assert.match(css, /goal-flag__orbit--outer \{\s*animation: goal-arc-orbit-b 4\.2s linear -0\.9s infinite;/)
  assert.match(css, /@keyframes goal-arc-orbit-a \{\s*from \{ transform: rotate\(0deg\); \}\s*to \{ transform: rotate\(360deg\); \}/)
  assert.match(css, /@keyframes goal-arc-orbit-b \{\s*from \{ transform: rotate\(0deg\); \}\s*to \{ transform: rotate\(-360deg\); \}/)
  assert.match(css, /\.goal-flag--phase-arcs \.goal-flag__orbit \{ animation: none; \}/)
  assert.match(demo, /data-preview="phase-arcs">[\s\S]*?variant="phase-arcs"/)
})

test("wind wave is continuous, tip flutters, anchored endpoints and 18px box remain fixed", () => {
  assert.equal(FLAG_BASE_PERIOD_SECONDS, 2.65)
  const samples = [0, 0.1, 0.35, 0.8, 1.27, 2.1, 2.8].map(seconds =>
    sampleFlagMotion(seconds, 1))
  assert.ok(samples.every(frame => frame.outline.startsWith("M12 2 ")))
  assert.ok(samples.every(frame => frame.outline.endsWith(" L12 10 Z")))
  assert.ok(samples.every(frame => frame.shadow.includes(" Z M") && frame.highlight.endsWith(" Z")),
    "Fold patches are part of the same deforming cloth mesh")
  assert.ok(new Set(samples.map(frame => frame.tipY)).size > 4,
    "The trailing edge must flutter rather than only changing line thickness")
  assert.ok(Math.abs(samples[0].tipY - samples[3].tipY) > 0.2)
  assert.ok(Math.abs(samples[0].shadowOpacity - samples[3].shadowOpacity) > 0.02,
    "The moving folds must change their light response")
  const before = sampleFlagMotion(0.7), after = sampleFlagMotion(0.7 + 1 / 60)
  assert.ok(Math.abs(before.tipY - after.tipY) < 0.08,
    "Physical movement must be continuous at real display frame rates")
  const light = sampleFlagMotion(0.7, 0.35), strong = sampleFlagMotion(0.7, 1.7)
  assert.ok(Math.abs(light.tipY - 6) < Math.abs(strong.tipY - 6),
    "The wind strength slider must affect actual cloth displacement")
  assert.notEqual(sampleFlagMotion(0.7, 1, 0).outline, sampleFlagMotion(0.7, 1, 1.27).outline,
    "Adjacent Goal icons must flutter with independent phases")
})

test("stream simulation schedules every tool in order and preserves the final headline", () => {
  const events = scheduleToolStream(batches)
  assert.equal(events.length, 6)
  assert.deepEqual(events.map(event => event.batchId), [
    "execute-a", "execute-a", "execute-b", "execute-b", "execute-b", "execute-c",
  ])
  assert.equal(events[0].startMs, FIRST_TOOL_MS)
  assert.ok(events.every((event, index) =>
    event.startMs === FIRST_TOOL_MS + index * TOOL_START_INTERVAL_MS &&
    event.finishMs - event.startMs === TOOL_RESULT_DELAY_MS))
  assert.ok(events.every((event, index) =>
    !index || events[index - 1].finishMs < event.startMs))
  assert.equal(events.at(-1)?.label, describeTool(batches[2].children[0]))
  assert.ok(streamEndMs(batches) > events.at(-1).finishMs)
  assert.equal(streamEndMs([]) > 0, true)
})

test("statistics/clock header is removed; tool streaming and replay remain", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const app = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.doesNotMatch(app, /tool-group__statistics|reason-demo__stream-status|StreamClockIcon/)
  assert.doesNotMatch(css, /reason-demo__stream-clock|reason-demo__stream-latest/)
  assert.match(app, /groupExecuteReasonRows\(rows\)/,
    "The demo must use the published production SDK grouping algorithm")
  assert.match(app, /onClick=\{stream\.replay\}/)
  assert.match(app, /status: "running" as const/)
})

test("parent reason and child tool data are both projected from native-like Tool Status events", () => {
  const projection = readFileSync(new URL("./tool-rows.ts", import.meta.url), "utf8")
  assert.match(projection, /function projectParent\(batch: ReasonBatch\)/)
  assert.match(projection, /name: "Execute", arguments: JSON\.stringify/)
  assert.match(projection, /projection\.renderer !== "execute_reason"/)
  assert.match(projection, /type: "tool_batch_snapshot"/)
  assert.match(projection, /type: "tool_batch_result"/)
})
