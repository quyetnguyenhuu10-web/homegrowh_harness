import { expect, test } from "bun:test"
import { renderEntries } from "../src/package/database-render-projection.js"
import type { RuntimeEvent } from "../src/runtime.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const errors = { isError: is_hh_error, normalizeError: normalize_error }

const event = (row: number, type: string, data: unknown): RuntimeEvent => ({
  kind: "event", row_position: BigInt(row), sequence: BigInt(row), timestamp_ms: BigInt(row),
  source: "sessions_v2", level: 2, type, references: [], data,
})

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } }
}

function packet(id: string, name: string, value: unknown, failure: unknown = null) {
  return { version: 1, tool: name, call_id: id, results: [{ ok: failure === null,
    value: failure === null ? value : null, error: failure }] }
}

function restored(name: string, args: Record<string, unknown>, value: unknown, failure: unknown = null) {
  const id = `call-${name}`
  const source = call(id, name, args)
  const inner = packet(id, name, value, failure)
  const outer = { version: 1, tool: source, call_id: id, results: [{ ok: true, value: inner, error: null }] }
  return renderEntries(errors, [
    event(1, "tool_snapshot", { call_id: id, tool_call: source }),
    event(2, "tool_result", { call_id: id, result: { role: "tool", tool_call_id: id,
      content: JSON.stringify(outer) } }),
  ]).entries[0]?.item
}

test("ComputerMovePoint / ComputerTypeTextElement project action-specific arguments", () => {
  const move = restored("ComputerMovePoint", {
    window: "12345", point: { x: 280, y: 130 },
  }, true)
  expect(move).toMatchObject({ type: "tool", name: "ComputerMovePoint", payload: {
    window: "12345", action: "Move only", target: "(280, 130)", success: true,
  } })
  const text = restored("ComputerTypeTextElement", {
    window: "12345", element: { name: "Composer", path: [0, 3] },
    text: "Hello Computer Use",
  }, true)
  expect(text).toMatchObject({ type: "tool", name: "ComputerTypeTextElement", payload: {
    window: "12345", action: "Click + type · 18 characters", target: "Composer · 0/3", success: true,
  } })
  expect(JSON.stringify(text)).not.toContain("Hello Computer Use")
})

test("Computer Register/Cancel Session project active state for TUI", () => {
  expect(restored("ComputerRegisterSession", {}, { active: true })).toMatchObject({
    type: "tool", name: "ComputerRegisterSession", payload: { active: true, success: true },
  })
  expect(restored("ComputerCancelSession", {}, { active: false })).toMatchObject({
    type: "tool", name: "ComputerCancelSession", payload: { active: false, success: true },
  })
  const invalid = restored("ComputerRegisterSession", {}, { active: false })
  expect(invalid).toMatchObject({ type: "tool", name: "ComputerRegisterSession", payload: {
    active: false, success: false,
  } })
  const inactive = { source: "computer_use_v2", operation: "scan_windows", type: "session_inactive",
    message: "Register first", data: [], causes: [] }
  expect(restored("ComputerScanWindows", {}, null, inactive)).toMatchObject({
    type: "tool", name: "ComputerScanWindows", payload: { success: false, error: inactive },
  })
})

test("Computer Get Window projects physical geometry", () => {
  const item = restored("ComputerGetWindow", { window: "12345" }, {
    window: "12345", title: "Calculator", process_id: 42, class_name: "CalcApp",
    x: 100, y: 200, width: 300, height: 400, foreground: true,
    minimized: false, maximized: false,
    elements: [{ index: 3, reference: { name: "Equals", control_type: 50000 }, enabled: true, offscreen: false }],
    truncated: false,
  })
  expect(item).toMatchObject({ type: "tool", name: "ComputerGetWindow", payload: {
    window: "12345", success: true,
    info: { title: "Calculator", x: 100, y: 200, width: 300, height: 400, processId: 42 },
    elements: [{ index: 3, name: "Equals", controlType: 50000, enabled: true }],
  } })
})

test("Computer List Elements projects independent UIA metadata", () => {
  const item = restored("ComputerListElements", { window: "12345", max_depth: 6 }, {
    truncated: false,
    elements: [{ index: 3, reference: { name: "Equals", control_type: 50000 },
      enabled: true, offscreen: false }],
  })
  expect(item).toMatchObject({ type: "tool", name: "ComputerListElements", payload: {
    window: "12345", success: true, truncated: false,
    elements: [{ index: 3, name: "Equals", controlType: 50000, enabled: true }],
  } })
})

test("Computer Scan Windows projects separate titled HWND rows", () => {
  const item = restored("ComputerScanWindows", {}, [
    { window: "44", title: "Editor", process_id: 20, foreground: true, visible: true },
    { window: "55", title: "Browser", process_id: 30, foreground: false, visible: true },
  ])
  expect(item).toMatchObject({ type: "tool", name: "ComputerScanWindows", payload: {
    success: true, windows: [{ window: "44", title: "Editor" }, { window: "55", title: "Browser" }],
  } })
})

test("Computer Screenshot projects PNG dimensions, never the model image data URL", () => {
  const id = "screen-1"
  const source = call(id, "ComputerScreenshotWindow", { window: "12345" })
  const image = "data:image/png;base64,DO_NOT_FORWARD_THIS_TO_TUI"
  const inner = packet(id, "ComputerScreenshotWindow", { mime: "image/png", width: 729, height: 299 })
  const item = renderEntries(errors, [
    event(1, "tool_snapshot", { call_id: id, tool_call: source }),
    event(2, "tool_result", { call_id: id, result: {
      role: "tool", tool_call_id: id, content: [
        { type: "input_text", text: JSON.stringify(inner) },
        { type: "input_image", image_url: image },
      ],
    } }),
  ]).entries[0]?.item
  expect(item).toMatchObject({ type: "tool", name: "ComputerScreenshotWindow", payload: {
    window: "12345", success: true, image: { mime: "image/png", width: 729, height: 299 },
  } })
  expect(JSON.stringify(item)).not.toContain("DO_NOT_FORWARD_THIS_TO_TUI")
})

test("Computer Use nested HHError survives projection without downgrading", () => {
  const original = { source: "computer_use_v2", operation: "computer_use", type: "not_found",
    message: "Window is gone", data: [{ hwnd: "12345" }], causes: [{
      source: "windows", operation: "IsWindow", type: "system_error", message: "Invalid HWND",
      data: [{ code: 1400 }], causes: [],
    }] }
  const item = restored("ComputerLeftClickPoint", { window: "12345", point: { x: 1, y: 2 } }, null, original)
  expect(item).toMatchObject({ type: "tool", name: "ComputerLeftClickPoint", payload: {
    success: false, failureMessage: "Window is gone", error: original,
  } })
})
