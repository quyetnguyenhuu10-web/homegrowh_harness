import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { afterAll, beforeAll, expect, test } from "bun:test"
import { createElement } from "react"
import { readFileSync } from "node:fs"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { createToolStatusParser } from "@hh/tool-status"
import { renderToStaticMarkup } from "react-dom/server"
import { countDigitSlots, expandReadToolRows, groupToolRuns, statisticsSweepStates, summarizeToolRun, toolStatisticLabel, ToolGroupScroll } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const initialLocale = getLocale()
beforeAll(() => setLocale("en"))
afterAll(() => setLocale(initialLocale))

const tool = (id: string): ChatRenderItem => ({ type: "tool", id, name: "read", payload: { filePath: id } })

test("tool statistics reserve a visible chevron outside ellipsized long labels", () => {
  const longName = "CustomLongExtensionTool".repeat(30)
  const item: ChatRenderItem = { type: "tool", id: "long", name: longName as "read",
    payload: { filePath: "irrelevant" } }
  const html = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "long", items: [item] }, "body"))
  const stats = html.slice(html.indexOf('class="tool-group__statistics"'), html.indexOf('class="tool-group__viewport-shell"'))
  expect(stats).toContain(longName)
  expect(stats).toContain('class="tool-group__chevron"')
  expect(stats.indexOf('class="tool-group__chevron"')).toBeGreaterThan(stats.indexOf('class="tool-group__tool-counts"'))
  expect(stats).toMatch(/<\/span><svg[^>]*class="tool-group__chevron"/)
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_spacing.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.tool-group__tool-counts\s*\{[^}]*flex:\s*0 1 auto;[^}]*overflow:\s*hidden;/s)
  expect(css).toMatch(/\.tool-group__chevron\s*\{[^}]*flex:\s*none;/s)
})
const retry = (status: "running" | "completed" | "failed", id = "retry-1"): ChatRenderItem => ({
  type: "tool", id, name: "retry", payload: {
    status, attempt: 2, maximum: 5, turnId: "turn-2",
  },
})

test("retry is a peer of adjacent tool groups, before and after native completion", () => {
  for (const status of ["running", "completed", "failed"] as const) {
    const rows = [tool("first"), retry(status), tool("last")]
    const groups = groupToolRuns(rows)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toEqual(rows)
    expect(statisticsSweepStates(groups)).toEqual([true])
    expect(summarizeToolRun(groups[0]!)).toEqual({ total: 3, tools: [
      { name: "read", count: 2 }, { name: "retry", count: 1 },
    ] })
    const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
      renderBuffer: createChatRenderBuffer(rows), inputBuffer: { push() {} },
    }))
    expect(html.match(/class="tool-group__scroll"/g)).toHaveLength(2)
    expect(html.match(/class="tool-group__content"/g)).toHaveLength(2)
    expect(html).toContain('data-row-id="retry-1"')
    expect(html).toContain(`class="execute-reason-branch session-control-branch retry-tool" data-status="${status}"`)
    const inside = html.slice(html.indexOf('class="tool-group__content"'))
    expect(inside.indexOf('data-row-id="first"')).toBeLessThan(inside.indexOf('data-row-id="retry-1"'))
    expect(inside.indexOf('data-row-id="retry-1"')).toBeLessThan(inside.indexOf('data-row-id="last"'))
    expect(html).not.toContain('class="tool-group__stat-name">Retry</span>')
  }
})

test("retry and cancel are peer timeline branches; reply and user split runs", () => {
  const cancellation: ChatRenderItem = { type: "tool", id: "stop", name: "cancel",
    payload: { status: "running" } }
  const rows: ChatRenderItem[] = [retry("running"), tool("a"),
    { type: "reply", id: "answer", content: "answer" },
    tool("b"), retry("failed", "retry-2"), cancellation, tool("c"),
    { type: "user", id: "next", content: "next" }, retry("completed", "retry-3")]
  expect(groupToolRuns(rows).map(group => group.map(item => item.id))).toEqual([
    ["retry-1", "a"], ["answer"], ["b", "retry-2", "stop", "c"],
    ["next"], ["retry-3"],
  ])
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: createChatRenderBuffer(rows), inputBuffer: { push() {} },
  }))
  expect(html.match(/class="tool-group__scroll"/g)).toHaveLength(3)
  const cancelAt = html.indexOf('data-row-id="stop"')
  expect(cancelAt).toBeGreaterThan(0)
  expect(html.slice(0, cancelAt)).toContain('data-row-id="retry-2"')
  expect(html.slice(cancelAt)).toContain('data-row-id="c"')
})

test("statistics sweep belongs to each consecutive tool group and stops only at later text", () => {
  const renderBuffer = createChatRenderBuffer([tool("a")])
  const render = (canCancel: boolean) => renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer, inputBuffer: { push() {} }, canCancel,
  }))
  const heading = 'class="tool-group__statistics" data-running="true"'
  expect(render(true)).toContain(heading)
  renderBuffer.append([tool("b")])
  expect(render(true).split(heading)).toHaveLength(2)
  expect(render(false)).toContain(heading)
  renderBuffer.update("b", { ...tool("b"), lifecycle: {
    status: "completed", startedAtMs: 1, finishedAtMs: 2,
  } })
  expect(render(false)).toContain(heading)
  renderBuffer.append([{ type: "reply", id: "reply", content: "done" }])
  expect(render(true)).not.toContain(heading)
  renderBuffer.append([tool("c")])
  expect(render(true).split(heading)).toHaveLength(2)
  expect(render(true)).toContain('class="tool-group__statistics" data-running="false"')
  expect(render(false).split(heading)).toHaveLength(2)
  renderBuffer.append([tool("d")])
  expect(render(true).split(heading)).toHaveLength(2)
  renderBuffer.append([{ type: "reply", id: "second-reply", content: "next text" }])
  expect(render(true)).not.toContain(heading)
  renderBuffer.append([tool("e")])
  expect(render(false).split(heading)).toHaveLength(2)
  expect(render(false).match(/class="tool-group__statistics" data-running="false"/g)).toHaveLength(2)
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_spacing.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.tool-group__statistics\s*\{[^}]*font:\s*inherit;[^}]*font-weight:\s*400;/)
  expect(css).toContain('.tool-group__statistics[data-running="true"] .tool-group__tool-counts {')
  expect(css).toContain('animation: tool-group-statistics-sweep 2.4s linear infinite')
  expect(css).toContain('@keyframes tool-group-statistics-sweep')
  expect(css).not.toContain('animation: tool-heading-sweep')
  expect(css).not.toContain('var(--tool-sweep-pass')
  expect(css).not.toContain('[data-finishing="true"]')
})

test("statistics starts a new sweep after text and ignores empty text items", () => {
  const rows: ChatRenderItem[] = [tool("a"), tool("b"),
    { type: "reply", id: "empty", content: "  " }, tool("c"),
    { type: "reply", id: "text", content: "hello" }, tool("d"), tool("e")]
  const groups = groupToolRuns(rows)
  expect(statisticsSweepStates(groups)).toEqual([false, false, false, false, true])
  expect(statisticsSweepStates(groupToolRuns(rows.slice(0, 4)))).toEqual([true, false, true])
})

test("a read batch renders one transcript tool bubble per entry, with the original group scroll", () => {
  const batch: ChatRenderItem = {
    type: "tool", id: "native-read", callId: "read-call", name: "read",
    payload: { reads: [
      { filePath: "src/one.ts", offset: 1, limit: 10 },
      { filePath: "src/one.ts", offset: 11, limit: 10 },
      { filePath: "src/two.ts", offset: 1, limit: 20 },
    ] },
    lifecycle: { status: "running", startedAtMs: Date.now() - 1000 },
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
  const render = () => renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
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
    payload: { ...batch.payload, success: false, failureMessage: "Read denied", results: [
      { filePath: "src/one.ts", ok: true },
      { filePath: "src/one.ts", ok: false },
      { filePath: "src/two.ts", ok: true },
    ] },
    lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 200 },
  }
  const finished = expandReadToolRows([completed])
  expect(finished.map(item => item.id)).toEqual(rows.map(item => item.id))
  expect(finished.map(item => item.type === "tool" ? item.lifecycle?.status : null)).toEqual([
    "completed", "completed", "completed",
  ])
  buffer.update("native-read", completed)
  const html = render()
  expect(html.match(/class="tool-row read-tool"/g)).toHaveLength(3)
  expect(html).toContain('data-row-id="native-read:read:1" data-tool-status="completed"')
  expect(html.match(/Read denied/g)).toHaveLength(1)
  expect(html).not.toContain('data-tool-status="failed"')
})

test("completed read and edit_file failures end tool-group sweep even while the Session stays active", () => {
  const buffer = createChatRenderBuffer([{
    type: "tool", id: "read-error", name: "read", payload: {
      reads: [{ filePath: "src/denied.ts" }], success: false, failureMessage: "Read denied",
    }, lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 130 },
  }, {
    type: "tool", id: "edit-error", name: "edit_file", payload: {
      edits: [{ path: "src/missing.ts", oldContent: "before", newContent: "after" }],
      success: false, failureMessage: "Edit rejected",
    }, lifecycle: { status: "completed", startedAtMs: 140, finishedAtMs: 180 },
  }])
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: buffer, inputBuffer: { push() {} }, canCancel: true,
  }))
  expect(html).toContain('data-row-id="read-error:read:0" data-tool-status="completed"')
  expect(html).toContain('data-row-id="edit-error" data-tool-status="completed"')
  expect(html).toContain("Read denied")
  expect(html).toContain("Edit rejected")
  expect(html).toContain('class="tool-group__statistics" data-running="false"')
  expect(html).not.toContain('data-tool-status="failed"')
  expect(html).not.toContain('data-tool-sweep="active"')
})

test("failed DSL tool_result projects into read/edit UI without inventing a failed lifecycle", () => {
  const document: unknown = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const parser = createToolStatusParser(document)
  const failure = parser.normalize(JSON.stringify({ results: [
    { ok: false, error: { message: "Native file operation denied" } },
  ] }))
  expect(failure.success).toBe(false)
  const readPayload = parser.project("read", { reads: [{ filePath: "src/blocked.ts" }] }, failure).payload
  const editPayload = parser.project("edit_file", { edits: [
    { path: "src/blocked.ts", old_content: "old", new_content: "new" },
  ] }, failure).payload
  const rows: ChatRenderItem[] = [
    { type: "tool", id: "dsl-read", name: "read", payload: readPayload,
      lifecycle: { status: "completed", startedAtMs: 1, finishedAtMs: 2 } },
    { type: "tool", id: "dsl-edit", name: "edit_file", payload: editPayload,
      lifecycle: { status: "completed", startedAtMs: 3, finishedAtMs: 4 } },
  ]
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: createChatRenderBuffer(rows), inputBuffer: { push() {} }, canCancel: true,
  }))
  expect(html.match(/Native file operation denied/g)).toHaveLength(2)
  expect(html).toContain('data-row-id="dsl-read:read:0" data-tool-status="completed"')
  expect(html).toContain('data-row-id="dsl-edit" data-tool-status="completed"')
  expect(html).not.toContain('data-tool-status="failed"')
  expect(html).toContain('class="tool-group__statistics" data-running="false"')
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

test("TerminalRun batch creates one normal bubble per command without changing native stream routing", () => {
  const commands = ["echo FIRST", "echo SECOND"]
  const parent: ChatRenderItem = {
    type: "tool", id: "native-run", callId: "tool-call-42", name: "TerminalRun",
    payload: { action: "run", arguments: { commands }, result: null, success: true },
    lifecycle: { status: "running", startedAtMs: 100 },
  }
  const pending = expandReadToolRows([parent])
  expect(pending).toHaveLength(2)
  expect(pending.map(item => item.id)).toEqual(["native-run:command:0", "native-run:command:1"])
  expect(pending.map(item => item.type === "tool" ? item.callId : null))
    .toEqual(["tool-call-42", "tool-call-42"])
  expect(pending.map(item => item.type === "tool" ? item.payload.arguments.command : null))
    .toEqual(commands)
  expect(summarizeToolRun(pending)).toEqual({
    total: 2, tools: [{ name: "TerminalRun", count: 2 }],
  })
  const buffer = createChatRenderBuffer([parent])
  const render = () => renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: buffer, inputBuffer: { push() {} },
  }))
  const before = render()
  expect(before.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
  expect(before).toContain('data-row-id="native-run:command:0"')
  expect(before).toContain('data-row-id="native-run:command:1"')
  expect(before).not.toContain("terminal-batch-tool")
  expect(before).toContain("terminal commands")

  const updated: ChatRenderItem = {
    ...parent, payload: { ...parent.payload,
      result: { batch: true, pty: true, commands: [
        { index: 0, terminalId: "term-first", command: commands[0],
          logPath: "db/terminal_logs/term-first/terminal.log", status: "running" },
        { index: 1, terminalId: "term-second", command: commands[1],
          logPath: "db/terminal_logs/term-second/terminal.log", status: "running" },
      ] },
      streams: [
        { index: 1, terminalId: "term-second",
          ansiBase64: btoa("SECOND OUTPUT"), completed: true },
        { index: 0, terminalId: "term-first",
          ansiBase64: btoa("FIRST OUTPUT"), completed: false },
      ],
    },
  }
  const split = expandReadToolRows([updated])
  expect(split.map(item => item.id)).toEqual(pending.map(item => item.id))
  if (split[0]?.type !== "tool" || split[1]?.type !== "tool") throw Error("Missing terminal command")
  expect(split[0].payload.stream?.ansiBase64).toBe(btoa("FIRST OUTPUT"))
  expect(split[1].payload.stream?.ansiBase64).toBe(btoa("SECOND OUTPUT"))
  expect(split.map(item => item.type === "tool" ? item.lifecycle?.status : null))
    .toEqual(["running", "completed"])
  expect(split.every(item => item.type === "tool" && item.payload.commandView === true)).toBe(true)
  buffer.update("native-run", updated)
  const after = render()
  expect(after.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
  expect(after).not.toContain('data-command-id=')
  expect(after).not.toContain('Log: db/terminal_logs/')
  expect(after).not.toContain('commandId:')
  expect(after).not.toContain('logPath:')
  expect(after).not.toContain('term-first')
  expect(after).not.toContain('term-second')
  expect(after).toContain('data-row-id="native-run:command:0" data-tool-status="running"')
  expect(after).toContain('data-row-id="native-run:command:1" data-tool-status="completed"')
  expect(after).not.toContain("terminal-batch-tool")

  const foreign = { ...updated, payload: { ...updated.payload,
    streams: [{ index: 0, terminalId: "term-other",
      ansiBase64: btoa("WRONG"), completed: true }],
  } }
  const unmatched = expandReadToolRows([foreign])
  if (unmatched[0]?.type !== "tool") throw Error("Missing command")
  expect(unmatched[0].payload.stream).toBeUndefined()
  expect(unmatched[0].lifecycle?.status).toBe("running")
})

test("TerminalManager selected IDs expand into independent rows without mixing command logs", () => {
  const ids = ["term-first", "term-second", "term-killed"]
  const source: ChatRenderItem = {
    type: "tool", id: "manager-batch", callId: "manager-call", name: "TerminalManager",
    payload: { action: "manager", arguments: { terminalIds: ids }, result: null, success: true },
    lifecycle: { status: "running", startedAtMs: 100 },
  }
  const pending = expandReadToolRows([source])
  expect(pending.map(row => row.id)).toEqual(ids.map(id => `manager-batch:terminal:${id}`))
  expect(pending.map(row => row.type === "tool" ? row.callId : null))
    .toEqual(["manager-call", "manager-call", "manager-call"])
  expect(summarizeToolRun(pending)).toEqual({
    total: 3, tools: [{ name: "TerminalManager", count: 3 }],
  })

  const states = [
    { terminalId: ids[0]!, status: "completed", running: false, exitCode: 0,
      logPath: "db/term-first/terminal.log" },
    { terminalId: ids[1]!, status: "running", running: true,
      logPath: "db/term-second/terminal.log" },
    { terminalId: ids[2]!, status: "killed", running: false, exitCode: null, logPath: "" },
  ]
  const result = {
    terminalIds: ids, terminals: states, commands: [
      { terminalId: ids[0], command: "echo first", status: "completed", logPath: states[0]!.logPath },
      { terminalId: ids[1], command: "echo second", status: "running", logPath: states[1]!.logPath },
    ],
  }
  const finished: ChatRenderItem = {
    ...source, payload: { ...source.payload, result, terminalStates: states },
    lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 200 },
  }
  const rows = expandReadToolRows([finished])
  expect(rows.map(row => row.id)).toEqual(pending.map(row => row.id))
  expect(rows.map(row => row.type === "tool" ? row.payload.arguments.terminalId : null)).toEqual(ids)
  expect(rows.map(row => row.type === "tool" ? row.payload.result?.commands : null)).toEqual([
    [result.commands[0]], [result.commands[1]], [],
  ])
  expect(rows.map(row => row.type === "tool" ? row.payload.result?.status : null))
    .toEqual(["completed", "running", "killed"])
  expect(rows.every(row => row.type === "tool" && row.payload.result?.terminalIds === undefined
    && row.payload.terminalStates?.length === 1)).toBe(true)
  const renderBuffer = createChatRenderBuffer([finished])
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer, inputBuffer: { push() {} },
  }))
  expect(html.match(/class="tool-row shell-tool terminal-manager"/g)).toHaveLength(3)
  for (const id of ids) expect(html).toContain(`data-row-id="manager-batch:terminal:${id}"`)
  expect(html).toContain("terminal management actions")
  expect(html).not.toContain("term-first, term-second, term-killed")
})

test("TerminalManager all-terminals response expands without requested IDs; single ID stays one row", () => {
  const result = { terminals: [
    { terminalId: "term-a", status: "completed", running: false, commands: [] },
    { terminalId: "term-b", status: "killed", running: false, commands: [] },
  ], commands: [] }
  const source: ChatRenderItem = { type: "tool", name: "TerminalManager", id: "all-manager",
    payload: { action: "manager", arguments: {}, result, success: true } }
  const all = expandReadToolRows([source])
  expect(all.map(row => row.id)).toEqual([
    "all-manager:terminal:term-a", "all-manager:terminal:term-b",
  ])
  expect(all.map(row => row.type === "tool" ? row.payload.result?.status : null))
    .toEqual(["completed", "killed"])
  const one: ChatRenderItem = {
    ...source, payload: { ...source.payload, arguments: { terminalId: "term-a" },
      result: { terminalId: "term-a", commands: [], status: "completed" } },
  }
  expect(expandReadToolRows([one])).toEqual([one])
})

test("rejected TerminalRun restores a neutral bubble per requested command with the exact original error", () => {
  const document: unknown = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const parser = createToolStatusParser(document)
  const error = {
    source: "sessions_v2", operation: "terminal_run", type: "permission_denied",
    message: "Terminal is not owned by this conversation",
    data: [{ terminalId: "term-expired" }], causes: [],
  }
  const projected = parser.project("TerminalRun", {
    commands: ["Get-Location", "Get-ChildItem -Force"], terminalId: "term-expired",
  }, { success: false, value: null, error, failureMessage: error.message })
  expect(projected.payload.error).toEqual(error)
  const source: ChatRenderItem = {
    id: "rejected-run", callId: "call-rejected", type: "tool", name: "TerminalRun",
    payload: projected.payload,
    lifecycle: { status: "completed", startedAtMs: 1000, finishedAtMs: 1001 },
  }
  const result = expandReadToolRows([source])
  expect(result).toHaveLength(2)
  expect(result.map(row => row.id)).toEqual(["rejected-run:command:0", "rejected-run:command:1"])
  expect(result.map(row => row.type === "tool" ? row.payload.arguments.command : ""))
    .toEqual(["Get-Location", "Get-ChildItem -Force"])
  expect(result.every(row => row.type === "tool" && row.payload.error === error
    && row.payload.result === null && row.lifecycle?.status === "completed")).toBe(true)
  expect(summarizeToolRun(result)).toEqual({ total: 2,
    tools: [{ name: "TerminalRun", count: 2 }] })
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: createChatRenderBuffer([source]), inputBuffer: { push() {} },
  }))
  expect(html.match(/class="tool-row shell-tool terminal-run-tool"/g)).toHaveLength(2)
  expect(html).toContain('data-row-id="rejected-run:command:0" data-tool-status="completed"')
  expect(html).toContain('data-row-id="rejected-run:command:1" data-tool-status="completed"')
  expect(html).not.toContain('data-tool-status="failed"')
  expect(html).not.toContain("permission_denied")
  expect(html).not.toContain("terminal-batch-tool")
})

test("live tool-status DSL projects read batches and preserves historical read rows", () => {
  const document: unknown = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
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
  expect(html).toContain('role="region" aria-label="Tool group"')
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
    "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_spacing.css", import.meta.url), "utf8")
  expect(css).toContain(".tool-group__digit-old { animation: tool-group-count-out")
  expect(css).toContain(".tool-group__digit-new { animation: tool-group-count-in")
  expect(css).toContain(".tool-group__digit-steady")
  expect(css).toContain(".tool-group__count {")
  expect(css).toContain("-webkit-text-fill-color: inherit")
  expect(css).toContain(".tool-group__content .tool-row { --tool-heading-color: #888888; }")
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
  expect(toolStatisticLabel("TerminalRun", 1)).toBe("terminal command")
  expect(toolStatisticLabel("TerminalRun", 2)).toBe("terminal commands")
  expect(toolStatisticLabel("RequestWorkspaceAccess", 1)).toBe("access request")
  expect(toolStatisticLabel("ComputerLeftClickPoint", 2)).toBe("computer actions: Left Click (point)")
})

test("tool group statistic labels switch between English and Vietnamese without changing count identities", () => {
  const items: ChatRenderItem[] = [
    { type: "tool", id: "1", name: "edit_file", payload: { path: "a" } },
    { type: "tool", id: "2", name: "read", payload: { filePath: "a" } },
    { type: "tool", id: "3", name: "read", payload: { filePath: "b" } },
    { type: "tool", id: "4", name: "TerminalRun", payload: { action: "run", arguments: { commands: ["pwd"] }, result: null, success: true } },
    { type: "tool", id: "5", name: "RequestWorkspaceAccess", payload: { path: "D:/other" } },
  ]
  const expected = summarizeToolRun(items)
  try {
    setLocale("en")
    const english = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "language", items }))
    const labels = (html: string) => html.slice(
      html.indexOf('<span class="tool-group__tool-counts">'), html.indexOf("<svg")).replace(/<[^>]*>/g, "")
    expect(labels(english)).toBe("1 edit, 2 reads, 1 terminal command, 1 access request")
    expect(english).toContain('aria-label="Tool group"')
    setLocale("vi")
    const vietnamese = renderToStaticMarkup(createElement(ToolGroupScroll, { rowId: "language", items }))
    expect(labels(vietnamese)).toBe("1 lượt sửa tệp, 2 lượt đọc, 1 lệnh terminal, 1 lượt xin quyền")
    expect(vietnamese).toContain('aria-label="Nhóm công cụ"')
    expect(toolStatisticLabel("ComputerLeftClickPoint", 2)).toBe("thao tác máy tính: Nhấp trái (tọa độ)")
    expect(toolStatisticLabel("NewPluginTool", 2)).toBe("NewPluginTool")
    expect(summarizeToolRun(items)).toEqual(expected)
  } finally { setLocale("en") }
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
