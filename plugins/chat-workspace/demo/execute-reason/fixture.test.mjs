import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { batches, toolCounts } from "./fixture.ts"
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
  assert.match(css, /\.reason-demo__reasons::before \{[^}]*inset: 45\.4875px auto 8px 8px;/,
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

test("Goal wind animation deforms only the flag cloth, with static fallback and reduced-motion support", () => {
  const icon = readFileSync(new URL("./goal-icon.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
  const demo = readFileSync(new URL("./main.tsx", import.meta.url), "utf8")
  assert.match(icon, /className="goal-flag__pole" d="M12 13V2"/,
    "The pole must stay fixed while only the cloth changes shape")
  assert.match(icon, /className="goal-flag__fabric"/)
  assert.match(icon, /M12 13V2l8 4-8 4/, "The official static Lucide Goal stays available")
  assert.match(icon, /M20\.561 10\.222a9 9 0 1 1-12\.55-5\.29/,
    "Target rings must never rotate or deform")
  assert.match(css, /\.goal-flag--animated \.goal-flag__fabric\s*\{[^}]*animation: goal-flag-soft-wind 2\.6s ease-in-out infinite;/s)
  assert.match(css, /@keyframes goal-flag-soft-wind/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*animation: none !important;/s)
  assert.match(css, /\.reason-demo__branch:nth-child\(2n\) \.goal-flag__fabric\s*\{ animation-delay: -\.65s; \}/,
    "Multiple Goal markers should not wave in lockstep")
  assert.match(demo, /const \[flagMotion, setFlagMotion\] = useState\(true\)/)
  assert.match(demo, /checked=\{flagMotion\} onChange=\{event => setFlagMotion\(event\.target\.checked\)\}/)
  assert.match(demo, /<ReasonBranch key=\{group\.parent\.callId\} group=\{group\} animated=\{flagMotion\}\/>/)
  assert.doesNotMatch(css, /\.execute-reason-marker/,
    "A demo must not change the production Goal presentation CSS")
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
