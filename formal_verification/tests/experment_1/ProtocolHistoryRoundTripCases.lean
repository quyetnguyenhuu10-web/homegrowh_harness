import experment_1.ProtocolHistoryRoundTrip
import experment_1.HistoryRuleJsonCases

/-!
# Two actual inbound JSON decoding protocols, one common DB history

The outbound rule documents are the exact OpenAI-compatible Chat/Responses
history JSON fixtures. The incoming rules deliberately use different selectors
and projections but produce the same canonical DB rows. No provider-specific
branch appears in ProtocolHistoryRoundTrip.decodeItem.
-/

namespace Experiment1.ProtocolHistoryRoundTripCases

open Lean Experiment1.ProtocolHistoryRoundTrip
open Experiment1.HistoryRuleJson (convertHistory)
open Experiment1.HistoryRuleJsonCases (chatSpec responsesSpec deepSeekSpec)

def chatDecoder : Json := json% {
  "cases": [
    {"when": {"path": ["role"], "equals": "user"}, "kind": "row",
     "emit": {"object": {"role": {"const": "user"}, "content": {"path": ["content"]}}}},
    {"when": {"path": ["role"], "equals": "assistant"}, "kind": "row",
     "emit": {"object": {"role": {"const": "assistant"},
       "content": {"optional_path": ["content"]},
       "tool_calls": {"optional_path": ["tool_calls"]},
       "reasoning_content": {"optional_path": ["reasoning_content"]}}}},
    {"when": {"path": ["role"], "equals": "tool"}, "kind": "row",
     "emit": {"object": {"role": {"const": "tool"},
       "content": {"path": ["content"]},
       "tool_call_id": {"path": ["tool_call_id"]}}}}
  ]
}

def responsesDecoder : Json := json% {
  "cases": [
    {"when": {"path": ["role"], "equals": "user"}, "kind": "row",
     "emit": {"object": {"role": {"const": "user"}, "content": {"path": ["content"]}}}},
    {"when": {"path": ["role"], "equals": "assistant"}, "kind": "assistant_text",
     "emit": {"path": ["content"]}},
    {"when": {"path": ["type"], "equals": "function_call"}, "kind": "assistant_call",
     "emit": {"object": {
       "id": {"path": ["call_id"]}, "type": {"const": "function"},
       "function": {"object": {"name": {"path": ["name"]},
         "arguments": {"path": ["arguments"]}}}}}},
    {"when": {"path": ["type"], "equals": "function_call_output"}, "kind": "row",
     "emit": {"object": {"role": {"const": "tool"},
       "tool_call_id": {"path": ["call_id"]}, "content": {"path": ["output"]}}}}
  ]
}

def call (id name args : String) : Json := Json.mkObj [
  ("id", .str id), ("type", .str "function"),
  ("function", Json.mkObj [("name", .str name), ("arguments", .str args)])]

def dbHistory (user answer id₁ name₁ args₁ id₂ name₂ args₂ out₁ out₂ : String) :
    List Json := [
  Json.mkObj [("role", .str "user"), ("content", .str user)],
  Json.mkObj [("role", .str "assistant"), ("content", .str answer),
    ("tool_calls", .arr #[call id₁ name₁ args₁, call id₂ name₂ args₂])],
  Json.mkObj [("role", .str "tool"), ("tool_call_id", .str id₁),
    ("content", .str out₁)],
  Json.mkObj [("role", .str "tool"), ("tool_call_id", .str id₂),
    ("content", .str out₂)]]

def witness : List Json := dbHistory
  "hi" "work" "call-a" "shell" "{\"cmd\":\"pwd\"}"
  "call-b" "read_file" "{\"path\":\"README.md\"}" "ok" "done"

-- Concrete, fully evaluated kernel theorems for the real JSON DSL fragments.
-- Universal representation independence is proved by
-- ProtocolHistoryRoundTrip.equal_db_implies_equal_target. These witnesses
-- establish this protocol pair's non-trivial decoding behavior.
theorem chat_round_trip_witness :
    ((convertHistory chatSpec witness).bind (decodeHistory chatDecoder)).toOption ==
      some witness := by
  native_decide

theorem responses_round_trip_witness :
    ((convertHistory responsesSpec witness).bind (decodeHistory responsesDecoder)).toOption ==
      some witness := by
  native_decide

theorem responses_to_chat_witness :
    ((convertHistory responsesSpec witness).bind (transcode responsesDecoder chatSpec)).toOption ==
      (convertHistory chatSpec witness).toOption := by
  native_decide

theorem chat_to_responses_witness :
    ((convertHistory chatSpec witness).bind (transcode chatDecoder responsesSpec)).toOption ==
      (convertHistory responsesSpec witness).toOption := by
  native_decide

def thinkingRecord : Json := json% {
  "role": "assistant", "content": "answer",
  "reasoning_content": "if present, preserve verbatim"
}

-- DeepSeek Chat can replay thinking if it exists, without requiring that the
-- field exists on every assistant record.
theorem deepseek_optional_thinking_witness :
    ((convertHistory deepSeekSpec [thinkingRecord]).bind
      (decodeHistory chatDecoder)).toOption == some [thinkingRecord] := by
  native_decide

theorem deepseek_without_thinking_witness :
    ((convertHistory deepSeekSpec [json% {"role":"assistant","content":"answer"}]).bind
      (decodeHistory chatDecoder)).toOption ==
    some [json% {"role":"assistant","content":"answer"}] := by
  native_decide

def callOnlyRecord : Json := Json.mkObj [
  ("role", .str "assistant"),
  ("tool_calls", .arr #[call "one" "read" "{}", call "two" "write" "{}"])]

theorem responses_tool_only_witness :
    ((convertHistory responsesSpec [json% {"role":"user","content":"go"}, callOnlyRecord]).bind
      (decodeHistory responsesDecoder)).toOption ==
    some [json% {"role":"user","content":"go"}, callOnlyRecord] := by
  native_decide

-- Fail closed: if a configured item has no matching case, does not have a
-- required tool-call ID, or is ambiguous, DB projection must not succeed.
theorem unknown_item_rejected :
    (decodeHistory responsesDecoder [json% {"type":"unknown"}]).isOk = false := by
  native_decide

theorem missing_call_id_rejected :
    (decodeHistory responsesDecoder [json% {"type":"function_call",
      "name":"tool","arguments":"{}"}]).isOk = false := by
  native_decide

end Experiment1.ProtocolHistoryRoundTripCases
