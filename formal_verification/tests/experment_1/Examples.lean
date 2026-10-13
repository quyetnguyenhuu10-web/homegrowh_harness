import experment_1.Request
import experment_1.History
import experment_1.ToolCall
import experment_1.ToolProjection
import experment_1.Wire

/-!
Executable Lean regression tests for two different declarative protocol rules.
All strings are fixture data, not baked into any engine primitive.
The traces illustrate representative endpoint conventions; they are not
certified copies of current public API responses.
-/

namespace Experiment1.Tests

namespace H
open Experiment1.History

def source : Environment :=
  [ ("model", .text "gpt-example"),
    ("context", .text "System instructions"),
    ("history", .array [
      .object [("role", .text "user"), ("content", .text "hello")]]),
    ("current", .array [
      .object [("role", .text "assistant"), ("content", .text "hi")]]) ]

def systemMessage : Template :=
  .objectMerge
    (.field "role" (.constant (.text "system")))
    (.field "content" (.source "context"))

def chatMessages : Template :=
  .arrayConcat
    (.singleton systemMessage)
    (.arrayConcat (.source "history") (.source "current"))

def chatRequest : Template :=
  .objectMerge
    (.field "model" (.source "model"))
    (.field "messages" chatMessages)

def otherRequest : Template :=
  .objectMerge
    (.field "model" (.source "model"))
    (.objectMerge
      (.field "system" (.source "context"))
      (.field "messages"
        (.arrayConcat (.source "history") (.source "current"))))

def withReasoningEffort : Template :=
  .objectMerge chatRequest
    (.field "reasoning_effort" (.constant (.text "high")))

-- The same generic interpreter can build different request shapes.
#guard (run source chatRequest ==
  some (.object [
    ("model", .text "gpt-example"),
    ("messages", .array [
      .object [
        ("role", .text "system"), ("content", .text "System instructions")],
      .object [("role", .text "user"), ("content", .text "hello")],
      .object [("role", .text "assistant"), ("content", .text "hi")]])]))

#guard (run source otherRequest ==
  some (.object [
    ("model", .text "gpt-example"),
    ("system", .text "System instructions"),
    ("messages", .array [
      .object [("role", .text "user"), ("content", .text "hello")],
      .object [("role", .text "assistant"), ("content", .text "hi")]])]))

-- Adding another request parameter changes only the DSL data.
#guard (run source withReasoningEffort ==
  some (.object [
    ("model", .text "gpt-example"),
    ("messages", .array [
      .object [
        ("role", .text "system"), ("content", .text "System instructions")],
      .object [("role", .text "user"), ("content", .text "hello")],
      .object [("role", .text "assistant"), ("content", .text "hi")]]),
    ("reasoning_effort", .text "high")]))

def normalizeMessage : Template :=
  .objectMerge
    (.field "role" (.select (.source "row") [.field "role"]))
    (.field "content" (.select (.source "row") [.field "content"]))

#guard (run source (.mapRows "history" "row" normalizeMessage) ==
  some (.array [
    .object [("role", .text "user"), ("content", .text "hello")]]))

-- A missing DB snapshot produces failure, rather than silently losing history.
#guard (run [] (.mapRows "history" "row" normalizeMessage)).isNone

end H

namespace T
open Experiment1.ToolProjection

def argText : String := "{\"city\":\"Hanoi\"}"
def validArgs (arguments : String) : Bool := arguments == argText

def openAiCompleted : Value :=
  .object [
    ("call_id", .text "call_1"),
    ("function", .object [
      ("name", .text "weather"), ("arguments", .text argText)])]

def alternateCompleted : Value :=
  .object [
    ("id", .text "call_1"),
    ("name", .text "weather"),
    ("input", .text argText)]

def openAiProjection : Rule :=
  { idPath := [.field "call_id"],
    namePath := [.field "function", .field "name"],
    argumentsPath := [.field "function", .field "arguments"] }

def alternateProjection : Rule :=
  { idPath := [.field "id"],
    namePath := [.field "name"],
    argumentsPath := [.field "input"] }

-- Different endpoint object layouts become the same canonical tool call.
#guard (project openAiProjection openAiCompleted).isSome
#guard (project alternateProjection alternateCompleted).isSome
#guard (project openAiProjection openAiCompleted ==
  project alternateProjection alternateCompleted)

-- Invalid rules cannot fabricate an arguments field.
#guard (project { openAiProjection with argumentsPath := [.field "missing"] }
  openAiCompleted).isNone

def openAiFraming : Wire.Rule :=
  { beginWhen := [
      ⟨[.field "type"], .text "response.output_item.added"⟩,
      ⟨[.field "item", .field "type"], .text "function_call"⟩],
    fragmentWhen := [
      ⟨[.field "type"], .text "response.function_call_arguments.delta"⟩],
    endWhen := [
      ⟨[.field "type"], .text "response.function_call_arguments.done"⟩],
    keyPath := [.field "output_index"],
    idPath := [.field "item", .field "call_id"],
    namePath := [.field "item", .field "name"],
    fragmentPath := [.field "delta"] }

def alternateFraming : Wire.Rule :=
  { beginWhen := [
      ⟨[.field "type"], .text "content_block_start"⟩,
      ⟨[.field "content_block", .field "type"], .text "tool_use"⟩],
    fragmentWhen := [
      ⟨[.field "type"], .text "content_block_delta"⟩,
      ⟨[.field "delta", .field "type"], .text "input_json_delta"⟩],
    endWhen := [⟨[.field "type"], .text "content_block_stop"⟩],
    keyPath := [.field "index"],
    idPath := [.field "content_block", .field "id"],
    namePath := [.field "content_block", .field "name"],
    fragmentPath := [.field "delta", .field "partial_json"] }

def openAiTrace : List Value :=
  [ .object [
      ("type", .text "response.output_item.added"),
      ("output_index", .natural 0),
      ("item", .object [
        ("type", .text "function_call"),
        ("call_id", .text "call_1"), ("name", .text "weather")])],
    .object [
      ("type", .text "response.function_call_arguments.delta"),
      ("output_index", .natural 0),
      ("delta", .text "{\"city\":\"")],
    .object [
      ("type", .text "response.function_call_arguments.delta"),
      ("output_index", .natural 0),
      ("delta", .text "Hanoi\"}")],
    .object [
      ("type", .text "response.function_call_arguments.done"),
      ("output_index", .natural 0)] ]

def alternateTrace : List Value :=
  [ .object [
      ("type", .text "content_block_start"),
      ("index", .natural 0),
      ("content_block", .object [
        ("type", .text "tool_use"),
        ("id", .text "call_1"), ("name", .text "weather")])],
    .object [
      ("type", .text "content_block_delta"),
      ("index", .natural 0),
      ("delta", .object [
        ("type", .text "input_json_delta"),
        ("partial_json", .text "{\"city\":\"Hanoi")])],
    .object [
      ("type", .text "content_block_delta"),
      ("index", .natural 0),
      ("delta", .object [
        ("type", .text "input_json_delta"),
        ("partial_json", .text "\"}")])],
    .object [
      ("type", .text "content_block_stop"),
      ("index", .natural 0)] ]

def consumeWire (rule : Wire.Rule) (events : List Value) (key : String) :
    Except String (ToolCall.State validArgs) :=
  events.foldlM (fun state wire =>
    match Wire.decode rule wire with
    | .error _ => .error "decode failed"
    | .ok none => .ok state
    | .ok (some tagged) =>
        match Wire.stepFor key .explicitEnd validArgs state tagged with
        | .error _ => .error "framing failed"
        | .ok next => .ok next) {}

def readyArguments : Except String (ToolCall.State validArgs) → Option String
  | .error _ => none
  | .ok state => state.ready.map (fun call => call.arguments)

-- No result before an explicit end marker, including a valid-looking prefix.
#guard (readyArguments (consumeWire openAiFraming
  (openAiTrace.take 3) "0")).isNone
#guard (readyArguments (consumeWire alternateFraming
  (alternateTrace.take 3) "0")).isNone

-- Both different wire protocols yield precisely the same finished arguments.
#guard (readyArguments (consumeWire openAiFraming openAiTrace "0") ==
  some argText)
#guard (readyArguments (consumeWire alternateFraming alternateTrace "0") ==
  some argText)

-- Interleaved traffic associated with a different key cannot pollute this call.
#guard (readyArguments (consumeWire openAiFraming openAiTrace "1")).isNone

-- Response content other than a tool-use delta is not a tool argument.
def textDelta : Value :=
  .object [
    ("type", .text "content_block_delta"),
    ("index", .natural 0),
    ("delta", .object [
      ("type", .text "text_delta"), ("text", .text "hello")])]
#guard (match Wire.decode alternateFraming textDelta with
  | .ok none => true
  | _ => false)

end T

end Experiment1.Tests
