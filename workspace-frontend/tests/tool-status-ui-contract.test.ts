import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "bun:test"
import type { RenderToolName } from "@hh/chat-ui-react"
import { createToolStatusParser } from "@hh/tool-status"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const rules = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8")) as { tools: Record<string, {renderer: string}>; dynamicTools: Record<string, {renderer: string}>; uiOwned: string[] }
test("SDK JSON failures satisfy the canonical application envelope and preserve normalization context", () => {
  const original = { source: "native", operation: "open", type: "system_error", message: "root", data: [{ code: 5 }], causes: [] }
  const native = Object.assign(new TypeError("serialization failed", { cause: original }), { errno: -13, syscall: "open", path: "a.ts", offset: 4n })
  const cycle = new Error("cycle", { cause: null }); cycle.cause = cycle
  const failures: unknown[] = [original, native, cycle, new AggregateError([native, original], "multiple"),
    undefined, null, "failure", 2n, NaN, Symbol("metadata"), new Set([2n]), new Map([["offset", 4n]]),
    new Date(0), [1n, undefined], { name: "custom", meta: { offset: 3n } }]
  for (const failure of failures) {
    const expected = normalize_error(failure, { source: "desktop_tool_status", operation: "JSON.stringify" })
    try { createToolStatusParser({ toJSON() { throw failure } }); assert.fail("Expected rejection") }
    catch (issue) {
      assert.ok(is_hh_error(issue))
      assert.deepEqual(issue.causes[0], expected)
      if (is_hh_error(failure)) assert.equal(issue.causes[0], failure)
      if (failure === native) assert.equal(issue.causes[0].causes[0], original)
    }
  }
})

// Exhaustive against the installed public UI type, checked by test:tool-status-contract.
const renderers = {
  ComputerCancelSession: true,
  ComputerDoubleClickElement: true,
  ComputerDoubleClickPoint: true,
  ComputerDragElement: true,
  ComputerDragPoint: true,
  ComputerGetWindow: true,
  ComputerLeftClickElement: true,
  ComputerLeftClickPoint: true,
  ComputerListElements: true,
  ComputerMoveElement: true,
  ComputerMovePoint: true,
  ComputerPressKeyElement: true,
  ComputerPressKeyPoint: true,
  ComputerRegisterSession: true,
  ComputerRightClickElement: true,
  ComputerRightClickPoint: true,
  ComputerScanWindows: true,
  ComputerScreenshotWindow: true,
  ComputerScrollElement: true,
  ComputerScrollPoint: true,
  ComputerTypeTextElement: true,
  ComputerTypeTextPoint: true,
  ExtensionDeploy: true,
  ExtensionList: true,
  ExtensionOpen: true,
  RequestWorkspaceAccess: true,
  SessionPermissions: true,
  SendMessage: true,
  ListConversations: true,
  Shell: true,
  Terminal: true,
  TerminalInput: true,
  TerminalKill: true,
  TerminalManager: true,
  TerminalRun: true,
  TerminalWrite: true,
  cancel: true,
  execute_reason: true,
  edit: true,
  edit_file: true,
  glob: true,
  grep: true,
  mcp: true,
  read: true,
  retry: true,
  shell: true,
  summary: true,
  todo_write: true,
  todowrite: true,
  view_image: true,
  web: true,
  webfetch: true,
  write: true,
} satisfies Record<RenderToolName, true>

test("every declared UI renderer is covered by the installed tool DSL", () => {
  const names = new Set(Object.keys(renderers))
  assert.equal(names.size, 53, "Unexpected change to the public UI tool contract")
  assert.deepEqual([...rules.uiOwned].sort(), ["cancel", "retry", "summary"])
  assert.equal(Object.keys(rules.tools).length, 52)
  for (const name of names) {
    if (rules.uiOwned.includes(name)) {
      assert.equal(rules.tools[name], undefined,
        `UI-owned status ${name} must not fabricate a provider tool call`)
      continue
    }
    assert.ok(Object.values(rules.tools).some(rule => rule.renderer === name)
      || Object.values(rules.dynamicTools).some(rule => rule.renderer === name),
      `No declaration projects to UI renderer ${name}`)
  }
  for (const rule of [...Object.values(rules.tools), ...Object.values(rules.dynamicTools)])
    assert.ok(names.has(rule.renderer), `Unknown UI renderer: ${rule.renderer}`)
})

test("standard Session tool names all have installed UI projection rules", () => {
  const standard: { function?: { name?: string } }[] = JSON.parse(readFileSync(
    new URL("../../package/tools/src/tool_groups/standard.json", import.meta.url), "utf8"))
  for (const item of standard) {
    const name = item.function?.name
    assert.ok(name && rules.tools[name], `Missing tool-status mapping for ${name}`)
  }
})
