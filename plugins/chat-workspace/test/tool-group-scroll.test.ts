import { expect, test } from "bun:test"
import { createElement } from "react"
import { readFileSync } from "node:fs"
import { ChatContainer } from "../../../package/chat-workspace/src/presentation/chat_container/container.public.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import { createToolStatusParser } from "../../../package/chat-workspace/lib/tool_status/dist/tool_status.public.js"
import { renderToStaticMarkup } from "react-dom/server"
import { countDigitSlots, expandReadToolRows, groupToolRuns, summarizeToolRun, toolStatisticLabel, ToolGroupScroll } from "../../../package/chat-workspace/src/presentation/chat_container/tool_group_scroll.js"
import type { ChatRenderItem } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"

const tool = (id: string): ChatRenderItem => ({ type: "tool", id, name: "read", payload: { filePath: id } })

test("running gradient belongs only to the live trailing tool run and stops at a boundary or session end", () => {
  const renderBuffer = createChatRenderBuffer([tool("a")])
  const render = (canCancel: boolean) => renderToStaticMarkup(createElement(ChatContainer, {
    renderBuffer, inputBuffer: { push() {} }, canCancel,
  }))
  expect(render(true)).toContain('class="tool-group__statistics" data-running="true"')
  renderBuffer.append([tool("b")])
  expect(render(true).match(/class="tool-group__statistics" data-running="true"/g)).toHaveLength(1)
  expect(render(false)).not.toContain('class="tool-group__statistics" data-running="true"')
  renderBuffer.append([{ type: "reply", id: "reply", content: "done" }])
  expect(render(true)).not.toContain('class="tool-group__statistics" data-running="true"')
  renderBuffer.append([tool("c")])
  expect(render(true).match(/class="tool-group__statistics" data-running="true"/g)).toHaveLength(1)
  expect(render(true).match(/class="tool-group__statistics" data-running="false"/g)).toHaveLength(1)
})

test("a read batch renders one transcript tool bubble per entry, with the original group scroll", () => {
  const batch: ChatRenderItem = {
    type: "tool", id: "native-read", callId: "read-call", name: "read",
    payload: { reads: [
      { filePath: "src/one.ts", offset: 1, limit: 10 },
      { filePath: "src/one.ts", offset: 11, limit: 10 },
      { filePath: "src/two.ts", offset: 1, limit: 20 },
    ] },
    lifecycle: { status: "running", startedAtMs: 100 },
  }
  const rows = expandReadToolRows([batch])
  expect(rows).toHaveLength(3)
  expect(rows.map(item => item.id)).toEqual([
    "native-read:read:0", "native-read:read:1", "native-read:read:2",
  ])
  expect(expandReadToolRows([batch])).toEqual(rows)
  expect(expandReadToolRows([batch])[0]).toBe(rows[0])
  expect(summarizeToolRun(rows)).toEqual({ total: 3, tools: [{ name: "read", count: 3 }] })
  const buffer = createChatRenderBuffer([batch])
  const render = () => renderToStaticMarkup(createElement(ChatContainer, {
    renderBuffer: buffer, inputBuffer: { push() {} },
  }))
  const running = render()
  expect(running.match(/class="tool-row read-tool"/g)).toHaveLength(3)
  expect(running).toContain("src/one.ts")
  expect(running).toContain("src/two.ts")
  expect(running).toContain("offset: 11")
  expect(running).toContain('class="tool-group__count">3</span> <span class="tool-group__stat-name">reads</span>')
  expect(running.match(/data-row-id="native-read:read:[012]"/g)).toHaveLength(3)
  expect(running.match(/class="tool-group__scroll"/g)).toHaveLength(1)
  expect(running).not.toContain('class="read-tool__batch"')

  const completed: ChatRenderItem = {
    ...batch,
    payload: { ...batch.payload, results: [
      { filePath: "src/one.ts", ok: true },
      { filePath: "src/one.ts", ok: false },
      { filePath: "src/two.ts", ok: true },
    ] },
    lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 200 },
  }
  const finished = expandReadToolRows([completed])
  expect(finished.map(item => item.id)).toEqual(rows.map(item => item.id))
  expect(finished.map(item => item.type === "tool" ? item.lifecycle?.status : null)).toEqual([
    "completed", "failed", "completed",
  ])
  buffer.update("native-read", completed)
  const html = render()
  expect(html.match(/class="tool-row read-tool"/g)).toHaveLength(3)
  expect(html).toContain('data-row-id="native-read:read:1" data-tool-status="failed"')
})

test("single-entry read batch creates exactly one bubble; historical one-file rows still display", () => {
  const multi = expandReadToolRows([{ type: "tool", name: "read", id: "one",
    payload: { reads: [{ filePath: "src/only.ts" }] } }])
  expect(multi).toHaveLength(1)
  expect(multi[0]).toMatchObject({ type: "tool", name: "read", id: "one:read:0",
    payload: { filePath: "src/only.ts" } })
  const legacy = tool("legacy")
  expect(expandReadToolRows([legacy])[0]).toBe(legacy)
})

test("live tool-status DSL projects read batches and preserves historical read rows", () => {
  const document: unknown = JSON.parse(readFileSync(new URL(
    "../../../package/chat-workspace/lib/tool_status/tool_status.json", import.meta.url), "utf8"))
  const parser = createToolStatusParser(document)
  const request = { reads: [
    { filePath: "src/one.ts" },
    { filePath: "src/two.ts", offset: 40, limit: 9 },
  ] }
  const projected = parser.project("read", request)
  expect(projected.renderer).toBe("read")
  expect(projected.payload).toMatchObject({ reads: [
    { filePath: "src/one.ts", offset: 1, limit: 2000 },
    { filePath: "src/two.ts", offset: 40, limit: 9 },
  ] })
  const legacy = parser.project("read", { filePath: "src/old.ts" })
  expect(legacy.payload).toMatchObject({ reads: [], filePath: "src/old.ts" })
  const event = { kind: "event", source: "sessions_v2", type: "tool_snapshot",
    data: { turn_id: 1, tool_index: 0, ready: true, tool_call: {
      id: "native-read", function: { name: "read", arguments: JSON.stringify(request) },
    } } }
  expect(parser.parse(event)).toMatchObject({ kind: "snapshot", name: "read", arguments: request })
})

test("only adjacent tools share a scroll run; all non-tool rows split it", () => {
  const rows: ChatRenderItem[] = [tool("a"), tool("b"), { type: "thinking", id: "c", content: "thinking" },
    tool("d"), { type: "reply", id: "e", content: "reply" }, tool("f"),
    { type: "user", id: "g", content: "next" }, tool("h")]
  const groups = groupToolRuns(rows)
  expect(groups.map(group => group.map(item => item.id))).toEqual([["a", "b"], ["c"], ["d"], ["e"], ["f"], ["g"], ["h"]])
  expect(groups.flat()).toEqual(rows)
  expect(groups[0]?.[0]).toBe(rows[0])
  expect(groupToolRuns([])).toEqual([])
})

test("appended adjacent tools retain the first run identity and do not mutate prior arrays", () => {
  const first = tool("first"), second = tool("second")
  const before = groupToolRuns([first])
  const after = groupToolRuns([first, second])
  expect(before[0]).toHaveLength(1)
  expect(after[0]?.[0]).toBe(first)
  expect(after[0]).toEqual([first, second])
})

test("group exposes a single transcript geometry row and accessible nested scroll region", () => {
  const html = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "tool-a", items: [tool("a")] }, "tool contents"))
  expect(html.match(/class="transcript-row /g)).toHaveLength(1)
  expect(html).toContain('data-row-id="tool-a"')
  expect(html).toContain('role="region" aria-label="Nhóm công cụ"')
  expect(html).toContain('tabindex="0"')
  expect(html).toContain("tool contents")
  expect(html).toContain('class="tool-group__statistics"')
  expect(html).toContain('class="tool-group__stat-name">read</span>')
  expect(html).toContain('aria-expanded="true" aria-controls=')
  expect(html).toContain('class="tool-group__chevron"')
  expect(html).not.toContain('tool-group__total')
  expect(html).not.toContain('tool-group__stat-times')
  expect(html.indexOf('class="tool-group__statistics"')).toBeLessThan(html.indexOf('class="tool-group__scroll"'))
})

test("statistics derive total and every tool name and update only when calls change", () => {
  const first = tool("a")
  const write: ChatRenderItem = { type: "tool", id: "b", name: "write", payload: { filePath: "b" } }
  expect(summarizeToolRun([first])).toEqual({ total: 1, tools: [{ name: "read", count: 1 }] })
  expect(summarizeToolRun([first, write, tool("c")])).toEqual({ total: 3,
    tools: [{ name: "read", count: 2 }, { name: "write", count: 1 }] })
  const completed: ChatRenderItem = { ...first, lifecycle: { status: "completed", startedAtMs: 1, finishedAtMs: 2 } }
  expect(summarizeToolRun([completed, write])).toEqual(summarizeToolRun([first, write]))
  expect(summarizeToolRun([])).toEqual({ total: 0, tools: [] })
})
test("count animation moves only changed digit positions, preserving common digits", () => {
  expect(countDigitSlots(123, 124)).toEqual([
    { old: "1", next: "1" }, { old: "2", next: "2" }, { old: "3", next: "4" },
  ])
  expect(countDigitSlots(9, 10)).toEqual([
    { old: " ", next: "1" }, { old: "9", next: "0" },
  ])
  expect(countDigitSlots(100, 99)).toEqual([
    { old: "1", next: " " }, { old: "0", next: "9" }, { old: "0", next: "9" },
  ])
  const css = readFileSync(new URL(
    "../../../package/chat-workspace/src/presentation/chat_container/tool_group_spacing.css", import.meta.url), "utf8")
  expect(css).toContain(".tool-group__digit-old { animation: tool-group-count-out")
  expect(css).toContain(".tool-group__digit-new { animation: tool-group-count-in")
  expect(css).toContain(".tool-group__digit-steady")
  expect(css).toContain("-webkit-text-fill-color: #e0e0e0")
  expect(css).not.toMatch(/\.tool-group__statistics\[data-running="true"\] \.tool-group__count/)
})
test("edit_file statistics count individual edits in a batch, not only native tool invocations", () => {
  const batch: ChatRenderItem = { type: "tool", id: "batch-edit", callId: "call-1", name: "edit_file",
    payload: { edits: [
      { path: "src/a.ts", oldContent: "a", newContent: "b" },
      { path: "src/a.ts", oldContent: "b", newContent: "c" },
      { path: "src/b.ts", oldContent: "d", newContent: "e" },
    ] }, lifecycle: { status: "running", startedAtMs: 100 } }
  const readBatch: ChatRenderItem = { type: "tool", id: "batch-read", name: "read",
    payload: { reads: [{ filePath: "src/a.ts" }, { filePath: "src/b.ts" }] } }
  const rows = expandReadToolRows([batch, readBatch])
  expect(rows).toHaveLength(3) // Edit remains one row; Read expands to two.
  expect(summarizeToolRun(rows)).toEqual({ total: 5, tools: [
    { name: "edit", count: 3 }, { name: "read", count: 2 },
  ] })
  const html = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "batch-edit", items: rows }))
  expect(html).toContain('class="tool-group__count">3</span> <span class="tool-group__stat-name">edits</span>')
  expect(html).toContain('class="tool-group__count">2</span> <span class="tool-group__stat-name">reads</span>')
  const completed: ChatRenderItem = { ...batch,
    payload: { ...batch.payload, results: [
      { path: "src/a.ts", ok: true }, { path: "src/a.ts", ok: false }, { path: "src/b.ts", ok: true },
    ] }, lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 200 } }
  expect(summarizeToolRun(expandReadToolRows([completed, readBatch]))).toEqual(summarizeToolRun(rows))
  expect(summarizeToolRun([{ type: "tool", id: "legacy", name: "edit", payload: {
    path: "src/a.ts", oldContent: "a", newContent: "b",
  } }])).toEqual({ total: 1, tools: [{ name: "edit", count: 1 }] })
})
test("write batch statistics count file writes just like edit and read, including duplicate paths and partial failure", () => {
  const writeBatch: ChatRenderItem = {
    type: "tool", id: "write-batch", callId: "write-call", name: "write",
    payload: { writes: [
      { filePath: "src/a.ts", content: "first\n" },
      { filePath: "src/a.ts", content: "second\n" },
      { filePath: "src/b.ts", content: "third\n" },
    ] },
    lifecycle: { status: "running", startedAtMs: 100 },
  }
  const editBatch: ChatRenderItem = { type: "tool", id: "edit-batch", name: "edit_file", payload: {
    edits: [{ path: "src/a.ts", oldContent: "first", newContent: "second" },
      { path: "src/b.ts", oldContent: "third", newContent: "fourth" }],
  } }
  const readBatch: ChatRenderItem = { type: "tool", id: "read-batch", name: "read",
    payload: { reads: [{ filePath: "src/a.ts" }, { filePath: "src/b.ts" }] } }
  const items = expandReadToolRows([writeBatch, editBatch, readBatch])
  expect(items).toHaveLength(4)
  expect(summarizeToolRun(items)).toEqual({ total: 7, tools: [
    { name: "write", count: 3 }, { name: "edit", count: 2 }, { name: "read", count: 2 },
  ] })
  const html = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "write-batch", items }))
  expect(html).toContain('class="tool-group__count">3</span> <span class="tool-group__stat-name">writes</span>')
  expect(html).toContain('class="tool-group__count">2</span> <span class="tool-group__stat-name">edits</span>')
  expect(html).toContain('class="tool-group__count">2</span> <span class="tool-group__stat-name">reads</span>')
  const failed: ChatRenderItem = {
    ...writeBatch, payload: { ...writeBatch.payload, success: false,
      successfulWrites: [{ index: 0, result: { filePath: "src/a.ts", ok: true } }] },
    lifecycle: { status: "failed", startedAtMs: 100, finishedAtMs: 200 },
  }
  expect(summarizeToolRun(expandReadToolRows([failed, editBatch, readBatch])))
    .toEqual(summarizeToolRun(items))
  expect(summarizeToolRun([{ type: "tool", name: "write", payload: {
    path: "legacy.ts", content: "legacy",
  } }])).toEqual({ total: 1, tools: [{ name: "write", count: 1 }] })
})
test("statistic labels use correct singular and plural English", () => {
  expect(toolStatisticLabel("edit", 1)).toBe("edit")
  expect(toolStatisticLabel("edit", 2)).toBe("edits")
  expect(toolStatisticLabel("read", 2)).toBe("reads")
  expect(toolStatisticLabel("write", 2)).toBe("writes")
  expect(toolStatisticLabel("run command", 1)).toBe("run command")
  expect(toolStatisticLabel("run command", 2)).toBe("run commands")
  expect(toolStatisticLabel("todo", 2)).toBe("todos")
})

test("summary uses count-first labels with commas and groups presentation aliases", () => {
  const items: ChatRenderItem[] = [
    { type: "tool", id: "e", name: "edit_file", payload: { path: "a" } },
    tool("r"),
    { type: "tool", id: "s", name: "Shell", payload: { command: "pwd" } },
    { type: "tool", id: "t", name: "todowrite", payload: { todos: [], success: true } },
  ]
  const html = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "e", items }))
  const summary = html.slice(html.indexOf('<span class="tool-group__tool-counts">'), html.indexOf('<svg'))
    .replace(/<[^>]*>/g, "")
  expect(summary).toBe("1 edit, 1 read, 1 run command, 1 todo")
  expect(summarizeToolRun([...items, { type: "tool", name: "shell", payload: { command: "ls" } }]).tools)
    .toContainEqual({ name: "run command", count: 2 })
})
