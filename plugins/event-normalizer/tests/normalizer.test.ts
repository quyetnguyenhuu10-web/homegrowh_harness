import { expect, test } from "bun:test";
import { createResponseState, createToolState, extractProviderFields, extractResponseText, ToolState } from "../src/index.js";
const delta = (value: unknown) => ({ source: "provider", type: "data", data: { phase: "request", raw: JSON.stringify({ choices: [{ delta: value }] }) } });
test("tool state starts at raw delta and advances at the specified lifecycle boundaries", () => {
  const state = createToolState();
  expect(state.updateToolState(delta({ tool_calls: [{ index: 0, function: { arguments: "{" } }] })).value).toBe(ToolState.dang_gui_yeu_cau);
  for (const [type, expected] of [["tool_snapshot", ToolState.da_gui_yeu_cau], ["tool_ready", ToolState.da_tiep_nhan],
    ["tool_call", ToolState.da_tiep_nhan], ["tool_result", ToolState.da_xu_ly_va_tra_ket_qua]]) {
    expect(state.updateToolState({ source: "sessions", type }).value).toBe(expected);
  }
});
test("response state changes with the current delta, with isolated session checkpoints", () => {
  const first = createResponseState(); const other = createResponseState();
  expect(first.updateResponseState(delta({ reasoning: "a" })).value).toBe("dang_suy_nghi");
  expect(first.updateResponseState(delta({ reasoning: "b", content: "c" })).value).toBe("dang_tra_loi");
  expect(first.updateResponseState(delta({ reasoning_content: "d" })).value).toBe("dang_suy_nghi");
  expect(other.responseStateCheckpoint()).toBeNull();
});
test("extraction handles aliases and raw tokens without mutating the event", () => {
  const event = delta({ reasoning_content: "a" }); const original = structuredClone(event);
  expect(extractResponseText(event).value).toBe("a");
  expect(event).toEqual(original);
  expect(extractResponseText({ source: "any", type: "any", data: { content: "reply" } }).value).toBe("reply");
  expect(extractResponseText(delta({ tool_calls: [] })).value).toBeNull();
  expect(extractResponseText({ source: "provider", type: "data", data: { raw: "{" } }).error?.operation).toBe("parse_provider_delta");
});
test("provider fields are normalized through alias configuration before consumers see them", () => {
  const event = delta({ reasoning_content: "think", content: "reply", tool_calls: [{ index: 2, id: "c", type: "function", function: { name: "run", arguments: "{}" } }] });
  expect(extractProviderFields(event).value).toEqual([{
    reasoning: "think",
    content: "reply",
    toolCalls: [{ index: 2, id: "c", type: "function", name: "run", argumentsText: "{}" }],
  }]);
});
