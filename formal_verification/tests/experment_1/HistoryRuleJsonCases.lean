import experment_1.HistoryRuleJson

/-!
An actual JSON DSL document (not provider-specific Lean branches) converts the
same canonical history to two different endpoint wire formats. In particular,
OpenAI Responses expands an assistant's tool_calls[] into separate input items.
-/

namespace Experiment1.HistoryRuleJsonCases

open Lean Experiment1.HistoryRuleJson

def chatSpec : Json := json% {
  "rules": {
    "user": [{"emit": {"object": {
      "role": {"const": "user"},
      "content": {"map_if_array": {
        "source": {"path": ["content"]},
        "cases": [
          {"when": {"path": ["type"], "equals": "input_text"},
           "emit": {"object": {"type": {"const": "text"}, "text": {"path": ["text"]}}}},
          {"when": {"path": ["type"], "equals": "input_image"},
           "emit": {"object": {"type": {"const": "image_url"},
                              "image_url": {"object": {"url": {"path": ["image_url"]}}}}}}
        ],
        "otherwise": {"path": []}
      }}
    }}}],
    "assistant": [{"when_present": ["content"], "emit": {"object": {
      "role": {"const": "assistant"},
      "content": {"map_if_array": {
        "source": {"optional_path": ["content"]},
        "cases": [
          {"when": {"path": ["type"], "equals": "input_text"},
           "emit": {"object": {"type": {"const": "text"}, "text": {"path": ["text"]}}}},
          {"when": {"path": ["type"], "equals": "input_image"},
           "emit": {"object": {"type": {"const": "image_url"},
                              "image_url": {"object": {"url": {"path": ["image_url"]}}}}}}
        ],
        "otherwise": {"path": []}
      }},
      "tool_calls": {"optional_path": ["tool_calls"]}
    }}}, {"when_present": ["tool_calls"], "when_absent": ["content"], "emit": {"object": {
      "role": {"const": "assistant"},
      "content": {"optional_path": ["content"]},
      "tool_calls": {"optional_path": ["tool_calls"]}
    }}}],
    "tool": [{"emit": {"object": {
      "role": {"const": "tool"},
      "tool_call_id": {"path": ["tool_call_id"]},
      "content": {"path": ["content"]}
    }}}]
  }
}

def responsesSpec : Json := json% {
  "rules": {
    "user": [{"emit": {"object": {
      "role": {"const": "user"},
      "content": {"path": ["content"]}
    }}}],
    "assistant": [
      {"when_present": ["response_item"], "emit": {"path": ["response_item"]}},
      {"when_present": ["content"], "when_absent": ["response_item"], "emit": {"object": {
        "role": {"const": "assistant"},
        "content": {"path": ["content"]},
        "phase": {"optional_path": ["phase"]}
      }}},
      {"each": ["tool_calls"], "when_absent": ["response_item"], "emit": {"object": {
        "type": {"const": "function_call"},
        "call_id": {"path": ["id"]},
        "name": {"path": ["function", "name"]},
        "arguments": {"path": ["function", "arguments"]}
      }}}
    ],
    "tool": [{"emit": {"object": {
      "type": {"const": "function_call_output"},
      "call_id": {"path": ["tool_call_id"]},
      "output": {"path": ["content"]}
    }}}]
  }
}

-- A third configuration preserves DeepSeek's reasoning_content when supplied.
def deepSeekSpec : Json := json% {
  "rules": {
    "user": [{"emit": {"object": {
      "role": {"const": "user"},
      "content": {"map_if_array": {
        "source": {"path": ["content"]},
        "cases": [
          {"when": {"path": ["type"], "equals": "input_text"},
           "emit": {"object": {"type": {"const": "text"}, "text": {"path": ["text"]}}}},
          {"when": {"path": ["type"], "equals": "input_image"},
           "emit": {"object": {"type": {"const": "image_url"},
                              "image_url": {"object": {"url": {"path": ["image_url"]}}}}}}
        ],
        "otherwise": {"path": []}
      }}
    }}}],
    "assistant": [{"when_present": ["content"], "emit": {"object": {
      "role": {"const": "assistant"},
      "content": {"map_if_array": {
        "source": {"optional_path": ["content"]},
        "cases": [
          {"when": {"path": ["type"], "equals": "input_text"},
           "emit": {"object": {"type": {"const": "text"}, "text": {"path": ["text"]}}}},
          {"when": {"path": ["type"], "equals": "input_image"},
           "emit": {"object": {"type": {"const": "image_url"},
                              "image_url": {"object": {"url": {"path": ["image_url"]}}}}}}
        ],
        "otherwise": {"path": []}
      }},
      "tool_calls": {"optional_path": ["tool_calls"]},
      "reasoning_content": {"optional_path": ["reasoning_content"]}
    }}}, {"when_present": ["tool_calls"], "when_absent": ["content"], "emit": {"object": {
      "role": {"const": "assistant"},
      "content": {"optional_path": ["content"]},
      "tool_calls": {"optional_path": ["tool_calls"]},
      "reasoning_content": {"optional_path": ["reasoning_content"]}
    }}}],
    "tool": [{"emit": {"object": {
      "role": {"const": "tool"},
      "tool_call_id": {"path": ["tool_call_id"]},
      "content": {"path": ["content"]}
    }}}]
  }
}

-- DeepSeek Responses currently uses the same canonical text/function-call
-- projection as the Responses fixture. This is a deliberate rule-level
-- equivalence, not an assertion about all future DeepSeek response metadata.
def genericResponsesSpec : Json := json% {
  "rules": {
    "user": [{"emit": {"object": {
      "role": {"const": "user"}, "content": {"path": ["content"]}
    }}}],
    "tool": [{"emit": {"object": {
      "type": {"const": "function_call_output"},
      "call_id": {"path": ["tool_call_id"]}, "output": {"path": ["content"]}
    }}}],
    "assistant": [
      {"when_present": ["content"], "emit": {"object": {
        "role": {"const": "assistant"}, "content": {"path": ["content"]}
      }}},
      {"each": ["tool_calls"], "emit": {"object": {
        "type": {"const": "function_call"},
        "call_id": {"path": ["id"]},
        "name": {"path": ["function", "name"]},
        "arguments": {"path": ["function", "arguments"]}
      }}}
    ]
  }
}
def deepSeekResponsesSpec : Json := genericResponsesSpec

def userRow : Json := json% {"role": "user", "content": "hello"}
def callA : Json := json% {
  "id": "call-a", "type": "function",
  "function": {"name": "shell", "arguments": "{\"cmd\":\"pwd\"}"}
}
def callB : Json := json% {
  "id": "call-b", "type": "function",
  "function": {"name": "read_file", "arguments": "{\"path\":\"README.md\"}"}
}
def assistantRow : Json := Json.mkObj [
  ("role", .str "assistant"),
  ("content", .str "working"),
  ("reasoning_content", .str "internal reasoning from DeepSeek"),
  ("tool_calls", .arr #[callA, callB])]
def resultA : Json := json% {
  "role": "tool", "tool_call_id": "call-a", "content": "ok"
}
def resultB : Json := json% {
  "role": "tool", "tool_call_id": "call-b", "content": "done"
}
def conversation : List Json := [userRow, assistantRow, resultA, resultB]

def chatExpected : List Json := [
  userRow,
  Json.mkObj [("role", .str "assistant"), ("content", .str "working"),
    ("tool_calls", .arr #[callA, callB])],
  resultA, resultB]

def responsesExpected : List Json := [
  userRow,
  json% {"role": "assistant", "content": "working"},
  json% {"type": "function_call", "call_id": "call-a", "name": "shell",
         "arguments": "{\"cmd\":\"pwd\"}"},
  json% {"type": "function_call", "call_id": "call-b", "name": "read_file",
         "arguments": "{\"path\":\"README.md\"}"},
  json% {"type": "function_call_output", "call_id": "call-a", "output": "ok"},
  json% {"type": "function_call_output", "call_id": "call-b", "output": "done"}]

-- Executable kernel-checked fixtures: 1->1 Chat vs 1->N Responses.
#guard (convertHistory chatSpec conversation).toOption == some chatExpected
#guard (convertHistory responsesSpec conversation).toOption == some responsesExpected
#guard (convertHistory deepSeekSpec [assistantRow]).toOption == some [assistantRow]
#guard (convertHistory deepSeekResponsesSpec conversation).toOption == some responsesExpected

def multimodalRow : Json := json% {"role": "user", "content": [
  {"type": "input_text", "text": "See this"},
  {"type": "input_image", "image_url": "data:image/png;base64,AQIDBA=="},
  {"type": "input_text", "text": "Describe it"}
]}
def multimodalChatRow : Json := json% {"role": "user", "content": [
  {"type": "text", "text": "See this"},
  {"type": "image_url", "image_url": {"url": "data:image/png;base64,AQIDBA=="}},
  {"type": "text", "text": "Describe it"}
]}
def readyChatRow : Json := json% {"role": "user", "content": [
  {"type": "text", "text": "Ready"},
  {"type": "image_url", "image_url": {
    "url": "data:image/png;base64,AQIDBA==", "detail": "high"}}
]}
-- All three configurations map canonical image/text parts, preserve chat parts,
-- retain ordinary text strings, and leave Responses arrays unchanged.
#guard (convertHistory chatSpec [multimodalRow]).toOption == some [multimodalChatRow]
#guard (convertHistory deepSeekSpec [multimodalRow]).toOption == some [multimodalChatRow]
#guard (convertHistory chatSpec [readyChatRow]).toOption == some [readyChatRow]
#guard (convertHistory deepSeekSpec [readyChatRow]).toOption == some [readyChatRow]
#guard (convertHistory responsesSpec [multimodalRow]).toOption == some [multimodalRow]
#guard (convertHistory genericResponsesSpec [multimodalRow]).toOption == some [multimodalRow]
#guard (convertHistory chatSpec [json% {"role": "user", "content": [
  {"type": "input_image"}
]}]).isOk == false
#guard (convertHistory chatSpec [json% {"role": "user", "content": [
  {"type": "unknown"}
]}]).toOption == some [json% {"role": "user", "content": [
  {"type": "unknown"}
]}]

-- The same claims hold for ALL strings, not just a canned conversation.
theorem response_user_all (s : String) :
    convertRow responsesSpec (Json.mkObj [("role", .str "user"), ("content", .str s)]) =
      .ok [Json.mkObj [("role", .str "user"), ("content", .str s)]] := by
  rfl

theorem response_tool_result_all (id output : String) :
    convertRow responsesSpec (Json.mkObj [
      ("role", .str "tool"), ("tool_call_id", .str id), ("content", .str output)]) =
      .ok [Json.mkObj [("type", .str "function_call_output"),
        ("call_id", .str id), ("output", .str output)]] := by
  rfl

def canonicalCall (id name args : String) : Json := Json.mkObj [
  ("id", .str id),
  ("type", .str "function"),
  ("function", Json.mkObj [("name", .str name), ("arguments", .str args)])]

def responseCall (id name args : String) : Json := Json.mkObj [
  ("type", .str "function_call"),
  ("call_id", .str id), ("name", .str name), ("arguments", .str args)]

-- Universal two-call proof: no hardcoded id/name/argument values. The
-- interpreter emits BOTH calls, in order, from one assistant message.
theorem responses_two_calls_all (id₁ name₁ arg₁ id₂ name₂ arg₂ : String) :
    convertRow responsesSpec (Json.mkObj [
      ("role", .str "assistant"),
      ("tool_calls", .arr #[canonicalCall id₁ name₁ arg₁, canonicalCall id₂ name₂ arg₂])]) =
    .ok [responseCall id₁ name₁ arg₁, responseCall id₂ name₂ arg₂] := by
  rfl

-- Universal two-call expansion applies to the DeepSeek Responses rule too.
theorem deepseek_responses_two_calls_all
    (id₁ name₁ arg₁ id₂ name₂ arg₂ : String) :
    convertRow deepSeekResponsesSpec (Json.mkObj [
      ("role", .str "assistant"),
      ("tool_calls", .arr #[canonicalCall id₁ name₁ arg₁, canonicalCall id₂ name₂ arg₂])]) =
    .ok [responseCall id₁ name₁ arg₁, responseCall id₂ name₂ arg₂] := by
  exact responses_two_calls_all id₁ name₁ arg₁ id₂ name₂ arg₂

-- For EVERY JSON value (including opaque encrypted reasoning) the Responses
-- DSL replays the exact original item. No field whitelist can erase metadata.
theorem native_responses_item_all (item : Json) :
    convertRow responsesSpec (Json.mkObj [
      ("role", .str "assistant"), ("response_item", item)]) = .ok [item] := by
  rfl

theorem native_responses_items_all (items : List Json) :
    convertHistory responsesSpec (items.map (fun item => Json.mkObj [
      ("role", .str "assistant"), ("response_item", item)])) = .ok items := by
  induction items with
  | nil => rfl
  | cons item rest ih =>
      simp only [List.map_cons]
      unfold convertHistory
      rw [native_responses_item_all item, ih]
      rfl

-- Optional reasoning is truly optional. Other providers do not create a
-- synthetic reasoning item from a missing property.
theorem optional_reasoning_absent_deepseek :
    convertRow deepSeekSpec (json% {"role": "assistant", "response_item": {
      "type": "reasoning", "encrypted_content": "opaque"
    }}) = .ok [] := by
  rfl

theorem optional_reasoning_absent_responses :
    convertRow responsesSpec (json% {"role": "assistant"}) = .ok [] := by
  rfl

-- Phase is kept when present and omitted when the provider never supplied it.
theorem commentary_phase_retained (content : String) :
    convertRow responsesSpec (Json.mkObj [
      ("role", .str "assistant"), ("content", .str content),
      ("phase", .str "commentary")]) =
      .ok [Json.mkObj [("role", .str "assistant"),
        ("content", .str content), ("phase", .str "commentary")]] := by
  rfl

-- Missing call IDs are failures; they are not silently synthesized.
#guard (convertRow responsesSpec (json% {"role": "tool", "content": "orphan"})).isOk == false

-- The rule itself is serializable JSON and can be loaded without Lean syntax.
#guard (Json.parse chatSpec.compress).toOption == some chatSpec
#guard (Json.parse responsesSpec.compress).toOption == some responsesSpec
#guard (Json.parse deepSeekSpec.compress).toOption == some deepSeekSpec
#guard (Json.parse deepSeekResponsesSpec.compress).toOption == some deepSeekResponsesSpec

end Experiment1.HistoryRuleJsonCases
