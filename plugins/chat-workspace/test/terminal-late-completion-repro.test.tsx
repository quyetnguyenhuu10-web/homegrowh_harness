import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { RenderToolRow } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { expandReadToolRows } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"
import { terminalBatchCommands } from "../../../package/chat-ui-react/src/presentation/tools/terminal/render_terminal.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

// Reduced fixture from the user's exported events: TerminalRun at row 309
// returned running=true with a native start but no finish; TerminalKill at
// row 361 subsequently returned the same terminal's exact finishedAtMs.
// The completion flag below models the native delta completion wire, which
// does not carry timestamps. No original shell command is executed.
const terminalId = "term-bb71af0d0c642674563355ff31627dad"
const startedAtMs = 1795548331011
const returnedAtMs = 1795548751025
const finishedAtMs = 1795548763221
const command = "fixture-only: long-running process"
const record = { index: 0, terminalId, command, running: true, status: "running", commandStatus: "running", startedAtMs, pty: false }
const pending: ChatRenderItem = {
  type: "tool", id: "repro", callId: "repro-call", name: "TerminalRun",
  payload: { action: "run", arguments: { commands: [command], pty: false }, success: true,
    result: { batch: true, pty: false, commands: [record] },
    streams: [{ index: 0, terminalId, ansiBase64: "", completed: false }] },
  lifecycle: { status: "running", startedAtMs },
}
function title(item: ChatRenderItem) {
  const [row] = expandReadToolRows([item])
  if (row?.type !== "tool") throw Error("Missing terminal row")
  const html = renderToStaticMarkup(createElement(RenderToolRow, { item: row, renderWorkspaceAccess: () => null }))
  const label = html.match(/class="tool-title shell-tool__name">([^<]*)<\/span>/)?.[1]
  if (!label) throw Error("Missing command label: " + html.slice(0,500))
  return { row, label }
}
test("reproduces missing TerminalRun clock after late completion without native finish timestamp", () => {
  if (pending.type !== "tool") throw Error("Invalid fixture")
  const locale = getLocale(); setLocale("vi")
  const now = Date.now; Date.now = () => returnedAtMs
  try {
    const before = title(pending)
    expect(before.label).toMatch(/420s/)
    const late: ChatRenderItem = { ...pending, lifecycle: { status: "completed", startedAtMs, finishedAtMs },
      payload: { ...pending.payload, streams: [{ index: 0, terminalId, ansiBase64: "", completed: true }] } }
    const reproduced = title(late)
    expect(reproduced.row.lifecycle?.finishedAtMs).toBeUndefined()
    expect(terminalBatchCommands(late.payload)[0]?.seconds).toBeUndefined()
    expect(reproduced.label).toBe("Đã chạy lệnh")
    const control: ChatRenderItem = { ...late, payload: { ...late.payload, result: { batch: true, pty: false,
      commands: [{ ...record, running: false, status: "killed", finishedAtMs }] } } }
    const restored = title(control)
    expect(restored.row.lifecycle?.finishedAtMs).toBe(finishedAtMs)
    expect(restored.label).toContain("432s")
    console.log(JSON.stringify({ before: before.label, missing: reproduced.label, positiveControl: restored.label, expectedDurationMs: finishedAtMs-startedAtMs }))
  } finally { Date.now = now; setLocale(locale) }
})
