import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  groupExecuteReasonRows, isExecuteReasonRow,
} from "../dist/presentation/chat_container/execute_reason_group.js"

const parent = (id, reason) => ({
  id: `row:${id}`, type: "tool", name: "execute_reason",
  callId: id, payload: { reason }, lifecycle: { status: "running", startedAtMs: 1 },
})
const child = (id, part, name = "read") => ({
  id: `child:${id}:${part}`, type: "tool", name,
  callId: `${id}/child/${part}`, payload: { filePath: `${part}.ts` },
})

test("exact parent call identity assigns each child; equal reasons merge into one visible header", () => {
  const a = parent("execute-a", "Kiểm tra mã nguồn")
  const b = parent("execute-b", "Kiểm tra mã nguồn ")
  const c = parent("execute-c", "Chạy thử")
  const a1 = child("execute-a", "read-1")
  const b1 = child("execute-b", "write-2", "write")
  const c1 = child("execute-c", "shell-1", "shell")
  const result = groupExecuteReasonRows([a, a1, b, b1, b, b1, c, c1])
  assert.ok(result)
  assert.equal(result.length, 2, "Repeated reasons must not create a new tree line or heading")
  assert.deepEqual(result.map(group => group.kind), ["reason", "reason"])
  assert.equal(result[0].reason, "Kiểm tra mã nguồn", "Preserve the first author's original display text")
  assert.deepEqual(result[0].children, [a1, b1], "No duplicate child for replayed snapshot")
  assert.deepEqual(result[1].children, [c1])
  assert.equal(result[0].parent, a)
  assert.equal(result[0].parentRows.length, 3)
  assert.equal(isExecuteReasonRow(a), true)
  assert.equal(isExecuteReasonRow(a1), false)
})

test("old DB calls without reason remain on the original legacy ToolGroupScroll path", () => {
  const legacy = [child("legacy-execute", "read-1"), child("legacy-execute", "read-2")]
  assert.equal(groupExecuteReasonRows(legacy), null)
  assert.equal(groupExecuteReasonRows([{
    id: "legacy-parent", type: "tool", name: "execute_reason", payload: { reason: "" },
  }, ...legacy]), null)
})

test("mixed direct/legacy tools retain their own order and never inherit a nearby reason", () => {
  const a = parent("execute-a", "Read source")
  const own = child("execute-a", "mine")
  const direct = { id: "direct:read", callId: "direct-read", type: "tool", name: "read", payload: {} }
  const legacy = child("legacy-parent", "not-mine")
  const result = groupExecuteReasonRows([a, direct, legacy, own])
  assert.ok(result)
  assert.deepEqual(result.map(group => group.kind), ["reason", "legacy"])
  assert.deepEqual(result[0].children, [own])
  assert.deepEqual(result[1].children, [direct, legacy])
})

test("per-reason group owns its own scroller without a second statistics header", () => {
  const scroll = readFileSync(new URL("../src/presentation/chat_container/tool_group_scroll.tsx", import.meta.url), "utf8")
  const ui = readFileSync(new URL("../src/presentation/chat_container/container.public.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("../src/presentation/chat_container/tool_group_spacing.css", import.meta.url), "utf8")
  assert.match(scroll, /showStatistics = true/)
  assert.match(scroll, /showStatistics && <button/)
  assert.match(ui, /groupExecuteReasonRows\(visibleItems\)/)
  assert.match(ui, /showStatistics=\{false\} sweepActive=\{false\}/)
  assert.match(ui, /sections\.map/)
  assert.match(ui, /section\.groups\.map/)
  assert.match(css, /execute-reason-run:not\(:has\(\.execute-reason-children:not\(\[hidden\]\) \.tool-group\)\)::before/)
  assert.match(css, /\.execute-reason-marker::before/)
  assert.match(css, /inset: 45\.4875px auto 8px 8px/)
})
