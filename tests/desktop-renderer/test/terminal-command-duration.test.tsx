import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { RenderToolRow } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { expandReadToolRows } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"
import { terminal, terminalBatchCommands } from "../../../package/chat-ui-react/src/presentation/tools/terminal/render_terminal.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const now = Date.now()
const commands = ["short command", "long command"]
const results = [
  { index: 0, terminalId: "term-short", command: commands[0], running: false,
    status: "exited", startedAtMs: now - 9000, finishedAtMs: now - 7000 },
  { index: 1, terminalId: "term-long", command: commands[1], running: false,
    status: "exited", startedAtMs: now - 8000, finishedAtMs: now - 1000 },
]
const parent: ChatRenderItem = {
  type: "tool", id: "batch", callId: "call-batch", name: "TerminalRun",
  payload: { action: "run", arguments: { commands }, success: true,
    seconds: 10, result: { batch: true, pty: false, commands: results },
    streams: results.map(record => ({ index: record.index, terminalId: record.terminalId,
      ansiBase64: "", completed: true })) },
  lifecycle: { status: "completed", startedAtMs: now - 10000, finishedAtMs: now },
}
const renderRow = (item: ChatRenderItem) => {
  if (item.type !== "tool") throw Error("Expected command row")
  return renderToStaticMarkup(createElement(RenderToolRow, {
    item, renderWorkspaceAccess: () => null,
  }))
}

test("multi-command TerminalRun retains separate native durations across completion and restores", () => {
  const locale = getLocale()
  setLocale("en")
  try {
    const split = expandReadToolRows([parent])
    expect(split).toHaveLength(2)
    expect(split.map(row => row.lifecycle?.startedAtMs)).toEqual([now - 9000, now - 8000])
    expect(split.map(row => row.lifecycle?.finishedAtMs)).toEqual([now - 7000, now - 1000])
    expect(split.map(row => row.type === "tool" ? row.payload.seconds : null)).toEqual([undefined, undefined])
    const outputs = split.map(renderRow)
    expect(outputs[0]).toContain("Ran command for 2s")
    expect(outputs[1]).toContain("Ran command for 7s")
    expect(outputs.join(" ")).not.toContain("Ran command for 10s")
    // A later parent update/restoration cannot replace per-command times.
    const restored = { ...parent, lifecycle: { status: "completed" as const,
      startedAtMs: now - 45000, finishedAtMs: now } }
    expect(expandReadToolRows([restored]).map(renderRow)).toEqual(outputs)
  } finally { setLocale(locale) }
})

test("TerminalRun batch presentation reads each native clock, never the shared tool clock", () => {
  if (parent.type !== "tool") throw Error("Expected batch")
  expect(terminalBatchCommands(parent.payload).map(command => command.seconds)).toEqual([2, 7])
  const locale = getLocale()
  setLocale("en")
  try {
    const html = renderToStaticMarkup(terminal(parent.payload))
    expect(html).toContain("Ran command for 2s")
    expect(html).toContain("Ran command for 7s")
    expect(html).not.toContain("Ran command for 10s")
  } finally { setLocale(locale) }
})

test("legacy multi-command results without native times do not inherit a fabricated batch duration", () => {
  if (parent.type !== "tool") throw Error("Expected batch")
  const legacy: ChatRenderItem = { ...parent, payload: { ...parent.payload,
    result: { batch: true, commands: results.map(({ startedAtMs: _startedAtMs, finishedAtMs: _finishedAtMs, ...rest }) => rest) } } }
  const locale = getLocale()
  setLocale("en")
  try {
    const rows = expandReadToolRows([legacy])
    expect(rows.map(row => row.lifecycle?.finishedAtMs)).toEqual([undefined, undefined])
    const html = rows.map(renderRow).join(" ")
    expect(html).not.toContain("Ran command for 10s")
    expect(html).not.toContain("Ran command for 0s")
    const batch = renderToStaticMarkup(terminal(legacy.payload))
    expect(batch).not.toContain("Ran command for 10s")
  } finally { setLocale(locale) }
})

test("legacy single-command history recovers its approximate tool duration instead of losing the clock", () => {
  if (parent.type !== "tool") throw Error("Expected batch")
  const single = {
    ...parent,
    payload: {
      ...parent.payload,
      arguments: { commands: ["old command"] },
      result: { batch: true, pty: false, commands: [{
        command: "old command", terminalId: "term-legacy", running: false, status: "exited",
      }] },
      streams: [{ index: 0, terminalId: "term-legacy", ansiBase64: "", completed: true }],
    },
  } satisfies ChatRenderItem
  const locale = getLocale()
  setLocale("en")
  try {
    const [row] = expandReadToolRows([single])
    expect(row?.lifecycle?.startedAtMs).toBe(now - 10000)
    expect(row?.lifecycle?.finishedAtMs).toBe(now)
    if (row?.type !== "tool") throw Error("Missing legacy child")
    expect(row.payload.approximateDuration).toBe(true)
    expect(renderRow(row)).toContain("Ran command for about 10s")
    expect(renderToStaticMarkup(terminal({ ...single.payload, seconds: 10 })))
      .toContain("Ran command for about 10s")
    setLocale("vi")
    expect(renderRow(row)).toContain("Đã chạy lệnh trong khoảng 10s")
    // The original DB result is untouched; this is display-only recovery.
    expect(single.payload.result.commands[0]).not.toHaveProperty("startedAtMs")
    expect(single.payload.result.commands[0]).not.toHaveProperty("finishedAtMs")
  } finally { setLocale(locale) }
})

test("a completed command does not adopt another still-running command's parent clock", () => {
  if (parent.type !== "tool") throw Error("Expected batch")
  const ongoing: ChatRenderItem = { ...parent,
    payload: { ...parent.payload, result: { batch: true, commands: [
      results[0],
      { ...results[1], running: true, status: "running", finishedAtMs: undefined },
    ] }, streams: [
      { index: 0, terminalId: "term-short", ansiBase64: "", completed: true },
      { index: 1, terminalId: "term-long", ansiBase64: "", completed: false },
    ] }, lifecycle: { status: "running", startedAtMs: now - 10000 },
  }
  const split = expandReadToolRows([ongoing])
  expect(split.map(row => row.lifecycle?.status)).toEqual(["completed", "running"])
  expect(split[0]?.lifecycle?.finishedAtMs).toBe(now - 7000)
  expect(split[1]?.lifecycle?.finishedAtMs).toBeUndefined()
  const locale = getLocale()
  setLocale("en")
  try {
    expect(renderRow(split[0]!)).toContain("Ran command for 2s")
    expect(renderRow(split[1]!)).toContain("Running command for ")
  } finally { setLocale(locale) }
})

test("a pending pipe TerminalRun with no native timestamp stays running and retains actionable feedback", () => {
  if (parent.type !== "tool") throw Error("Expected batch")
  // terminal_started allocates the process before tool_result or its native
  // startedAtMs arrives. No clock must NOT mean no feedback correlation.
  const pending: ChatRenderItem = {
    ...parent, sendId: "send-live",
    lifecycle: { status: "running", startedAtMs: now - 1800 },
    payload: { action: "run", arguments: { commands: ["sleep 60"], pty: false },
      result: { batch: true, pty: false, status: "running" },
      nativeCommands: [{ index: 0, terminalId: "term-active" }],
      streams: [{ index: 0, terminalId: "term-active", ansiBase64: "", completed: false }],
      earlyFinishPendingResult: true, success: false, status: "running" },
  }
  const [child] = expandReadToolRows([pending])
  expect(child?.lifecycle?.status).toBe("running")
  if (child?.type !== "tool") throw Error("Missing pending command")
  expect(child.payload.seconds).toBeUndefined()
  expect(child.payload.commandView).toBe(true)
  expect(child.payload.earlyFinishPendingResult).toBe(true)
  const locale = getLocale()
  setLocale("en")
  try {
    const html = renderToStaticMarkup(createElement(RenderToolRow, {
      item: child,
      terminalRequestBuffer: { push() {} },
      renderWorkspaceAccess: () => null,
    }))
    expect(html).toContain("Running command")
    expect(html).not.toContain("Ran command")
    expect(html).toContain('class="terminal-finish-early__trigger"')
    expect(html).toContain('aria-label="Send feedback to the model"')
    expect(html).toContain('viewBox="0 0 42 42"')

    // A trusted terminal_started allocation supplies a per-command event
    // timestamp while the native result is still pending. It must drive the
    // live clock without changing the feedback eligibility.
    const withStart: ChatRenderItem = { ...pending, payload: {
      ...pending.payload,
      nativeCommands: [{ index: 0, terminalId: "term-active", startedAtMs: Date.now() - 2600 }],
    } }
    const [timed] = expandReadToolRows([withStart])
    if (timed?.type !== "tool") throw Error("Missing timed preview")
    expect(timed.payload.approximateDuration).toBe(true)
    expect(timed.payload.commandStartedAtMs).toBeGreaterThan(0)
    const timedHtml = renderToStaticMarkup(createElement(RenderToolRow, {
      item: timed, terminalRequestBuffer: { push() {} },
      renderWorkspaceAccess: () => null,
    }))
    expect(timedHtml).toMatch(/Running command for about [23]s/)
    expect(timedHtml).toContain('class="terminal-finish-early__trigger"')

    // Only an allocated command gets its own clock and actionable feedback.
    const partialBatch: ChatRenderItem = { ...withStart, payload: {
      ...withStart.payload, arguments: { commands: ["sleep 60", "sleep 45"], pty: false },
      nativeCommands: [{ index: 0, terminalId: "term-active", startedAtMs: Date.now() - 2600 }, null],
    } }
    const children = expandReadToolRows([partialBatch])
    expect(children).toHaveLength(2)
    const first = renderToStaticMarkup(createElement(RenderToolRow, {
      item: children[0]!, terminalRequestBuffer: { push() {} },
      renderWorkspaceAccess: () => null,
    }))
    const notAllocated = renderToStaticMarkup(createElement(RenderToolRow, {
      item: children[1]!, terminalRequestBuffer: { push() {} },
      renderWorkspaceAccess: () => null,
    }))
    expect(first).toContain('class="terminal-finish-early__trigger"')
    expect(notAllocated).toContain("Running command")
    expect(notAllocated).not.toContain('class="terminal-finish-early__trigger"')

    // If the authentic tool result has already been delivered, the process
    // may still run but the model result can no longer be amended.
    const delivered: ChatRenderItem = { ...pending, payload: {
      ...pending.payload,
      result: { batch: true, pty: false, commands: [{
        index: 0, terminalId: "term-active", command: "sleep 60",
        status: "running", running: true,
      }] },
      earlyFinishPendingResult: false,
    } }
    const [deliveredChild] = expandReadToolRows([delivered])
    if (deliveredChild?.type !== "tool") throw Error("Missing delivered command")
    const readonlyHtml = renderToStaticMarkup(createElement(RenderToolRow, {
      item: deliveredChild,
      terminalRequestBuffer: { push() {} },
      renderWorkspaceAccess: () => null,
    }))
    expect(readonlyHtml).toContain("Running command")
    expect(readonlyHtml).not.toContain('class="terminal-finish-early__trigger"')
  } finally { setLocale(locale) }
})
