import experment_1.BatchFraming

/-!
# Chat-Completions-style tool-call stream families

OpenAI Chat Completions, DeepSeek Chat Completions and Mistral-compatible
streams can carry multiple indexed tool calls in a single delta event, and
terminate at the choice finish_reason rather than a per-call end event.

Each fixture has TWO interleaved tool calls. No per-provider interpreter is
used or generated.
-/

namespace Experiment1.BatchProviders
open Experiment1.ToolProjection

def hanoi : String := "{\"city\":\"Hanoi\"}"
def paris : String := "{\"city\":\"Paris\"}"
def valid (bytes : String) : Bool := bytes == hanoi || bytes == paris

def chatRule : BatchFraming.Rule :=
  { listPath := [.field "choices", .index 0, .field "delta", .field "tool_calls"],
    keyPath := [.field "index"],
    idPath := [.field "id"],
    namePath := [.field "function", .field "name"],
    argumentPath := [.field "function", .field "arguments"],
    finishWhen := [
      ⟨[.field "choices", .index 0, .field "finish_reason"], .text "tool_calls"⟩] }

def beginning (callIndex : Nat) (callId : String) (fragment : String) : Value :=
  .object [
    ("index", .natural callIndex),
    ("id", .text callId),
    ("type", .text "function"),
    ("function", .object [
      ("name", .text "get_weather"),
      ("arguments", .text fragment)])]

def delta (callIndex : Nat) (fragment : String) : Value :=
  .object [
    ("index", .natural callIndex),
    ("function", .object [("arguments", .text fragment)])]

def chunk (calls : List Value) : Value :=
  .object [("choices", .array [
    .object [
      ("index", .natural 0),
      ("delta", .object [
        ("tool_calls", .array calls)])]])]

def finish : Value :=
  .object [("choices", .array [
    .object [
      ("index", .natural 0),
      ("finish_reason", .text "tool_calls")]])]

def textOnly : Value :=
  .object [("choices", .array [
    .object [("delta", .object [
      ("content", .text "some ordinary text")])]])]

def trace (id0 id1 : String) : List Value :=
  [chunk [beginning 0 id0 "{\"city\":\"H",
          beginning 1 id1 "{\"city\":\"P"],
   textOnly,
   chunk [delta 1 "aris\"}", delta 0 "anoi\"}"],
   finish]

def completedArguments (key : String) (wire : List Value) :
    Option (String × String × String) :=
  match BatchFraming.runFor chatRule valid key wire with
  | .error _ => none
  | .ok result =>
      result.ready.map fun tool => (tool.id, tool.name, tool.arguments)

-- Three separately documented provider families, exact same rule + engine.
#guard completedArguments "0" (trace "openai-0" "openai-1") ==
  some ("openai-0", "get_weather", hanoi)
#guard completedArguments "1" (trace "openai-0" "openai-1") ==
  some ("openai-1", "get_weather", paris)

#guard completedArguments "0" (trace "deepseek-0" "deepseek-1") ==
  some ("deepseek-0", "get_weather", hanoi)
#guard completedArguments "1" (trace "deepseek-0" "deepseek-1") ==
  some ("deepseek-1", "get_weather", paris)

#guard completedArguments "0" (trace "mistral-0" "mistral-1") ==
  some ("mistral-0", "get_weather", hanoi)
#guard completedArguments "1" (trace "mistral-0" "mistral-1") ==
  some ("mistral-1", "get_weather", paris)

-- Even when the accumulated bytes already happen to be valid JSON, the
-- incomplete stream never reports a finished tool call in explicit-end mode.
#guard (completedArguments "0"
  ((trace "openai-0" "openai-1").take 3)).isNone

-- The protocol's finish marker is essential; losing it must not fake success.
#guard (completedArguments "1"
  ((trace "deepseek-0" "deepseek-1").take 3)).isNone

-- A malformed array that the DSL says should be tool_calls is an error.
def malformed : Value :=
  .object [("choices", .array [
    .object [("delta", .object [
      ("tool_calls", .text "not-an-array")])]])]

#guard (match BatchFraming.decode chatRule malformed with
  | .error .invalidCollection => true
  | _ => false)

-- A call fragment without a stable index fails instead of being assigned
-- arbitrarily to one of the concurrent tool calls.
#guard (match BatchFraming.decodeCall chatRule
    (.object [("function", .object [
      ("arguments", .text "fragment")])]) with
  | .error .missingKey => true
  | _ => false)

-- Global finish is a separate DSL condition, not tied to a specific call.
#guard (match BatchFraming.decode chatRule finish with
  | .ok .finishAll => true
  | _ => false)

-- A subsequent nonempty delta for a completed call is a protocol failure.
#guard (match BatchFraming.runFor chatRule valid "0"
  (trace "openai-0" "openai-1" ++ [chunk [delta 0 "late"]]) with
  | .error _ => true
  | .ok _ => false)

end Experiment1.BatchProviders
