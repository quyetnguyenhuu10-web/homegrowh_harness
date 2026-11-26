import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  groupExecuteReasonRows, isExecuteReasonRow,
} from "../dist/presentation/chat_container/execute_reason_group.js"

const parent = (id, statusMessage) => ({
  id: `row:${id}`, type: "tool", name: "execute_reason",
  callId: id, payload: { statusMessage }, lifecycle: { status: "running", startedAtMs: 1 },
})
const child = (id, part, name = "read") => ({
  id: `child:${id}:${part}`, type: "tool", name,
  callId: `${id}/child/${part}`, payload: { filePath: `${part}.ts` },
})

test("exact parent call identity assigns each child; equal statusMessages merge into one header", () => {
  const a = parent("execute-a", "Kiểm tra mã nguồn")
  const b = parent("execute-b", "Kiểm tra mã nguồn ")
  const c = parent("execute-c", "Chạy thử")
  const a1 = child("execute-a", "read-1")
  const b1 = child("execute-b", "write-2", "write")
  const c1 = child("execute-c", "shell-1", "shell")
  const result = groupExecuteReasonRows([a, a1, b, b1, b, b1, c, c1])
  assert.ok(result)
  assert.equal(result.length, 2, "Repeated statusMessages must not create a new tree line or heading")
  assert.deepEqual(result.map(group => group.kind), ["reason", "reason"])
  assert.equal(result[0].statusMessage, "Kiểm tra mã nguồn", "Preserve the first author's original display text")
  assert.deepEqual(result[0].children, [a1, b1], "No duplicate child for replayed snapshot")
  assert.deepEqual(result[1].children, [c1])
  assert.equal(result[0].parent, a)
  assert.equal(result[0].parentRows.length, 3)
  assert.equal(isExecuteReasonRow(a), true)
  assert.equal(isExecuteReasonRow(a1), false)
})

test("old DB calls without statusMessage remain on the original legacy ToolGroupScroll path", () => {
  const legacy = [child("legacy-execute", "read-1"), child("legacy-execute", "read-2")]
  assert.equal(groupExecuteReasonRows(legacy), null)
  assert.equal(groupExecuteReasonRows([{
    id: "legacy-parent", type: "tool", name: "execute_reason", payload: { statusMessage: "" },
  }, ...legacy]), null)
})

test("previously persisted renderer rows with reason still group their own children", () => {
  const legacyStatus = { id: "legacy-status", callId: "old-parent", type: "tool",
    name: "execute_reason", payload: { reason: "Đang đọc mã" } }
  const own = child("old-parent", "0")
  const groups = groupExecuteReasonRows([legacyStatus, own])
  assert.equal(groups?.length, 1)
  assert.equal(groups[0].statusMessage, "Đang đọc mã")
  assert.deepEqual(groups[0].children, [own])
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

test("fresh Execute parent and child rows do not create a legacy statistics segment", () => {
  const a = parent("call-one", "Đọc cấu trúc thư mục")
  const b = parent("call-two", "Đọc cấu trúc thư mục")
  const first = child("call-one", "0", "read")
  const second = child("call-two", "0", "grep")
  const grouped = groupExecuteReasonRows([a, first, b, second])
  assert.ok(grouped)
  assert.equal(grouped.length, 1, "Two Execute calls with equal statusMessage must show one Goal/header")
  assert.equal(grouped[0].kind, "reason")
  assert.deepEqual(grouped[0].children, [first, second],
    "Both tool calls must render under that statusMessage, never a legacy statistics header")
})

test("equal status messages separated by another Execute never merge", () => {
  const a = parent("a", "Inspect"), b = parent("b", "Run"), c = parent("c", "Inspect")
  const aa = child("a", "0"), bb = child("b", "0"), cc = child("c", "0")
  // Even late child rows must remain attached to their exact parent.
  const result = groupExecuteReasonRows([a, aa, b, c, cc, bb])
  assert.deepEqual(result.map(group => group.statusMessage), ["Inspect", "Run", "Inspect"])
  assert.deepEqual(result.map(group => group.children), [[aa], [bb], [cc]])
  assert.deepEqual(result.map(group => group.parent), [a, b, c])
  // A rejected intervening Execute still breaks status continuity, even though
  // it does not produce a visible empty Goal branch.
  const rejected = groupExecuteReasonRows([a, aa, b, c, cc])
  assert.deepEqual(rejected.map(group => group.children), [[aa], [cc]])
})

test("failed Execute parents with no child never produce empty Goal headers", () => {
  const failed = parent("failed-execute", "Kiểm tra repository")
  const legacy = child("old-execute", "0", "read")
  assert.deepEqual(groupExecuteReasonRows([failed]), [],
    "A parent rejected before native execution must not show an orphan reason")
  const mixed = groupExecuteReasonRows([failed, legacy])
  assert.equal(mixed?.length, 1)
  assert.equal(mixed[0].kind, "legacy")
  assert.deepEqual(mixed[0].children, [legacy],
    "Old/unreasoned tools retain their original statistics path")
})

test("errors are chronological timeline branches, never deduplicated Goal labels or tool children", () => {
  const first = parent("before", "Same status")
  const last = parent("after", "Same status")
  const firstChild = child("before", "0")
  const lastChild = child("after", "0")
  const error = { type: "error", id: "error:1", sendId: "s",
    error: { source: "chat_workspace", operation: "chat_request", type: "protocol_error",
      message: "Invalid renderer command", data: [], causes: [] } }
  const grouped = groupExecuteReasonRows([first, firstChild, error, last, lastChild])
  assert.deepEqual(grouped.map(group => group.kind), ["reason", "error", "reason"])
  assert.equal(grouped[1].row, error)
  assert.deepEqual(grouped[0].children, [firstChild])
  assert.deepEqual(grouped[2].children, [lastChild])
  assert.deepEqual(groupExecuteReasonRows([error]), [{ kind: "error", row: error }])
})

test("session controls and Summary remain chronological peers, not Goal children", () => {
  const a=parent("a","Inspect"), b=parent("b","Inspect")
  const r={type:"tool",name:"retry",id:"r",payload:{status:"running",attempt:1,maximum:3,turnId:"t"}}
  const c={type:"tool",name:"cancel",id:"c",payload:{status:"completed"}}
  const s={type:"tool",name:"summary",id:"s",payload:{status:"running"}}
  const result=groupExecuteReasonRows([a,child("a","0"),r,b,child("b","0"),c,s])
  assert.deepEqual(result.map(x=>x.kind),["reason","control","reason","control","control"])
  assert.equal(result[1].row,r)
  assert.equal(result[3].row,c)
  assert.equal(result[4].row,s)
  assert.deepEqual(groupExecuteReasonRows([s]), [{kind:"control",row:s}])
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
  assert.match(css, /--execute-rail-top: 45\.4875px;\s*--execute-rail-bottom: 8px;/)
  assert.match(css, /inset: var\(--execute-rail-top\) auto var\(--execute-rail-bottom\) calc\(var\(--execute-rail-center\) - var\(--execute-rail-width\) \/ 2\)/)
  assert.match(css, /left: calc\(var\(--execute-rail-center\) - var\(--execute-content-inset\) - var\(--goal-size\) \/ 2\)/)
})
