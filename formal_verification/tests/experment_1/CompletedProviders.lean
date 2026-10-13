import experment_1.ToolProjection

/-!
# Complete tool calls in seven documented protocol families

This suite tests path projection against independently shaped *fixtures*.
It verifies the Lean interpreter and selectors, NOT the live provider servers.

Providers: OpenAI Chat, OpenAI Responses, DeepSeek Chat, Mistral Chat,
Anthropic Messages, Gemini generateContent, Gemini Interactions and Cohere v2.
-/

namespace Experiment1.CompletedProviders
open Experiment1.ToolProjection

def argumentsText : String := "{\"city\":\"Hanoi\"}"
def argumentsObject : Value :=
  .object [("city", .text "Hanoi")]

def canonicalText (id : String) : Call :=
  ⟨id, "get_weather", .text argumentsText⟩

def canonicalObject (id : String) : Call :=
  ⟨id, "get_weather", argumentsObject⟩

-- Chat-completion response shape used by several independently documented
-- providers. Their headers, reasoning and other options remain distinct.
def chatResponse (callId : String) : Value :=
  .object [("choices", .array [
    .object [("message", .object [
      ("tool_calls", .array [
        .object [
          ("id", .text callId),
          ("type", .text "function"),
          ("function", .object [
            ("name", .text "get_weather"),
            ("arguments", .text argumentsText)])]])])]])]

def chatRule : Rule :=
  { idPath := [.field "choices", .index 0, .field "message",
               .field "tool_calls", .index 0, .field "id"],
    namePath := [.field "choices", .index 0, .field "message",
                 .field "tool_calls", .index 0, .field "function", .field "name"],
    argumentsPath := [.field "choices", .index 0, .field "message",
                      .field "tool_calls", .index 0, .field "function", .field "arguments"] }

#guard project chatRule (chatResponse "openai-1") == some (canonicalText "openai-1")
#guard project chatRule (chatResponse "deepseek-1") == some (canonicalText "deepseek-1")
#guard project chatRule (chatResponse "mistral-1") == some (canonicalText "mistral-1")

def responsesOutput : Value :=
  .object [("output", .array [
    .object [
      ("type", .text "function_call"),
      ("call_id", .text "response-1"),
      ("name", .text "get_weather"),
      ("arguments", .text argumentsText)]])]

def responsesRule : Rule :=
  { idPath := [.field "output", .index 0, .field "call_id"],
    namePath := [.field "output", .index 0, .field "name"],
    argumentsPath := [.field "output", .index 0, .field "arguments"] }

#guard project responsesRule responsesOutput == some (canonicalText "response-1")

def anthropicMessage : Value :=
  .object [("content", .array [
    .object [
      ("type", .text "tool_use"),
      ("id", .text "toolu-1"),
      ("name", .text "get_weather"),
      ("input", argumentsObject)]])]

def anthropicRule : Rule :=
  { idPath := [.field "content", .index 0, .field "id"],
    namePath := [.field "content", .index 0, .field "name"],
    argumentsPath := [.field "content", .index 0, .field "input"] }

#guard project anthropicRule anthropicMessage == some (canonicalObject "toolu-1")

def cohereMessage : Value :=
  .object [("message", .object [
    ("tool_calls", .array [
      .object [
        ("id", .text "cohere-1"),
        ("type", .text "function"),
        ("function", .object [
          ("name", .text "get_weather"),
          ("arguments", .text argumentsText)])]])])]

def cohereRule : Rule :=
  { idPath := [.field "message", .field "tool_calls", .index 0, .field "id"],
    namePath := [.field "message", .field "tool_calls", .index 0,
                 .field "function", .field "name"],
    argumentsPath := [.field "message", .field "tool_calls", .index 0,
                      .field "function", .field "arguments"] }

#guard project cohereRule cohereMessage == some (canonicalText "cohere-1")

-- Gemini generateContent returns functionCall.args as a structured object.
-- It need not expose a server tool-call ID: use a caller-supplied scoped ID.
def geminiGenerateContent : Value :=
  .object [("candidates", .array [
    .object [("content", .object [
      ("parts", .array [
        .object [("functionCall", .object [
          ("name", .text "get_weather"), ("args", argumentsObject)])]])])]])]

def geminiGenerateRule : FlexibleRule :=
  { identity := .external "turn-7/candidate-0/part-0",
    namePath := [.field "candidates", .index 0, .field "content",
                 .field "parts", .index 0, .field "functionCall", .field "name"],
    argumentsPath := [.field "candidates", .index 0, .field "content",
                      .field "parts", .index 0, .field "functionCall", .field "args"] }

#guard projectFlexible geminiGenerateRule geminiGenerateContent ==
  some (canonicalObject "turn-7/candidate-0/part-0")
#guard (projectFlexible { geminiGenerateRule with identity := .external "" }
  geminiGenerateContent).isNone

-- The separate Gemini Interactions API DOES identify function call steps.
def geminiInteraction : Value :=
  .object [("steps", .array [
    .object [
      ("type", .text "function_call"),
      ("id", .text "gemini-step-1"),
      ("name", .text "get_weather"),
      ("arguments", argumentsObject)]])]

def geminiInteractionRule : Rule :=
  { idPath := [.field "steps", .index 0, .field "id"],
    namePath := [.field "steps", .index 0, .field "name"],
    argumentsPath := [.field "steps", .index 0, .field "arguments"] }

#guard project geminiInteractionRule geminiInteraction ==
  some (canonicalObject "gemini-step-1")

-- Fail-closed behavior applies equally to every provider.
#guard (project { chatRule with argumentsPath := [.field "missing"] }
  (chatResponse "bad")).isNone
#guard (project { responsesRule with namePath := [.field "missing"] }
  responsesOutput).isNone
#guard (project { anthropicRule with idPath := [.field "missing"] }
  anthropicMessage).isNone
#guard (project { cohereRule with argumentsPath := [.field "missing"] }
  cohereMessage).isNone

end Experiment1.CompletedProviders
