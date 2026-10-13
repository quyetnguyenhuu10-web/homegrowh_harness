import experment_1.Wire
import experment_1.GlobalFraming

/-!
# Distinct event-based streams

Four provider protocols, one universal path/condition interpreter. Includes
interleaving of multiple active calls. These are representative wire fixtures
grounded in official documentation, not live integration tests.
-/

namespace Experiment1.StreamProviders
open Experiment1.ToolProjection

def hanoi : String := "{\"city\":\"Hanoi\"}"
def paris : String := "{\"city\":\"Paris\"}"
def validArgs (bytes : String) : Bool := bytes == hanoi || bytes == paris

def ready (state : Except String (Experiment1.ToolCall.State validArgs)) :
    Option (String × String × String) :=
  match state with
  | .error _ => none
  | .ok s => s.ready.map fun tool => (tool.id, tool.name, tool.arguments)

def run (rule : Wire.Rule) (key : String) (events : List Value) :
    Except String (Experiment1.ToolCall.State validArgs) :=
  events.foldlM (fun state event =>
    match Wire.decode rule event with
    | .error _ => .error "invalid event"
    | .ok none => .ok state
    | .ok (some tagged) =>
        match Wire.stepFor key .explicitEnd validArgs state tagged with
        | .ok next => .ok next
        | .error _ => .error "invalid tool call") {}

-- OpenAI Responses API: output_item.added -> arguments.delta -> arguments.done
def responses : Wire.Rule :=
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

def rBegin (index : Nat) (id : String) : Value :=
  .object [
    ("type", .text "response.output_item.added"),
    ("output_index", .natural index),
    ("item", .object [
      ("type", .text "function_call"),
      ("call_id", .text id),
      ("name", .text "get_weather")])]

def rDelta (index : Nat) (fragment : String) : Value :=
  .object [
    ("type", .text "response.function_call_arguments.delta"),
    ("output_index", .natural index),
    ("delta", .text fragment)]

def rEnd (index : Nat) : Value :=
  .object [
    ("type", .text "response.function_call_arguments.done"),
    ("output_index", .natural index)]

def rInterleaved : List Value := [
  rBegin 0 "oai-0",
  rBegin 1 "oai-1",
  rDelta 0 "{\"city\":\"Ha",
  rDelta 1 "{\"city\":\"Par",
  rDelta 0 "noi\"}",
  rDelta 1 "is\"}",
  rEnd 1,
  rEnd 0]

#guard ready (run responses "0" rInterleaved) ==
  some ("oai-0", "get_weather", hanoi)
#guard ready (run responses "1" rInterleaved) ==
  some ("oai-1", "get_weather", paris)

-- No end event -> never ready, even when the fragment already forms JSON.
#guard (ready (run responses "0" (rInterleaved.take 6))).isNone

-- Any nonempty mutation after a committed call must fail.
#guard (match run responses "0" (rInterleaved ++ [rDelta 0 "garbage"]) with
  | .error _ => true
  | .ok _ => false)

-- Anthropic: content blocks; nested delta type excludes text/reasoning deltas.
def anthropic : Wire.Rule :=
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

def aBegin : Value := .object [
  ("type", .text "content_block_start"),
  ("index", .natural 0),
  ("content_block", .object [
    ("type", .text "tool_use"),
    ("id", .text "toolu-0"), ("name", .text "get_weather"),
    ("input", .object [])])]

def aDelta (fragment : String) : Value := .object [
  ("type", .text "content_block_delta"),
  ("index", .natural 0),
  ("delta", .object [
    ("type", .text "input_json_delta"),
    ("partial_json", .text fragment)])]

def aText : Value := .object [
  ("type", .text "content_block_delta"),
  ("index", .natural 0),
  ("delta", .object [
    ("type", .text "text_delta"), ("text", .text "not a tool argument")])]

def aEnd : Value := .object [
  ("type", .text "content_block_stop"),
  ("index", .natural 0)]

def aTrace : List Value := [
  aBegin, aDelta "{\"city\":\"", aText,
  aDelta "Hanoi\"}", aEnd]

#guard ready (run anthropic "0" aTrace) ==
  some ("toolu-0", "get_weather", hanoi)
#guard (ready (run anthropic "0" (aTrace.take 4))).isNone
#guard (match Wire.decode anthropic aText with
  | .ok none => true
  | _ => false)

-- Cohere v2 Chat: tool-call-start/delta/end, different nested data path.
def cohere : Wire.Rule :=
  { beginWhen := [⟨[.field "type"], .text "tool-call-start"⟩],
    fragmentWhen := [⟨[.field "type"], .text "tool-call-delta"⟩],
    endWhen := [⟨[.field "type"], .text "tool-call-end"⟩],
    keyPath := [.field "index"],
    idPath := [.field "delta", .field "message", .field "tool_calls", .field "id"],
    namePath := [.field "delta", .field "message", .field "tool_calls",
                 .field "function", .field "name"],
    fragmentPath := [.field "delta", .field "message", .field "tool_calls",
                     .field "function", .field "arguments"] }

def cBegin : Value := .object [
  ("type", .text "tool-call-start"), ("index", .natural 0),
  ("delta", .object [("message", .object [
    ("tool_calls", .object [
      ("id", .text "co-0"),
      ("function", .object [
        ("name", .text "get_weather"), ("arguments", .text "")])])])])]

def cDelta (fragment : String) : Value := .object [
  ("type", .text "tool-call-delta"), ("index", .natural 0),
  ("delta", .object [("message", .object [
    ("tool_calls", .object [("function", .object [
      ("arguments", .text fragment)])])])])]

def cEnd : Value := .object [
  ("type", .text "tool-call-end"), ("index", .natural 0)]

def cTrace : List Value := [
  cBegin, cDelta "{\"city\":", cDelta "\"Hanoi\"}", cEnd]

#guard ready (run cohere "0" cTrace) ==
  some ("co-0", "get_weather", hanoi)
#guard (ready (run cohere "0" (cTrace.take 3))).isNone

-- Gemini Interactions: its END event can apply to every active function call.
-- This requires a generic finish-all primitive, NOT a fake per-call index.
def gemini : GlobalFraming.Rule :=
  { innerRule := {
      beginWhen := [
        ⟨[.field "event_type"], .text "step.start"⟩,
        ⟨[.field "step", .field "type"], .text "function_call"⟩],
      fragmentWhen := [
        ⟨[.field "event_type"], .text "step.delta"⟩,
        ⟨[.field "delta", .field "type"], .text "arguments"⟩],
      endWhen := [⟨[.field "event_type"], .text "unused-local-end"⟩],
      keyPath := [.field "index"],
      idPath := [.field "step", .field "id"],
      namePath := [.field "step", .field "name"],
      fragmentPath := [.field "delta", .field "partial_arguments"] },
    finishAllWhen := [⟨[.field "event_type"], .text "interaction.completed"⟩] }

def gBegin : Value := .object [
  ("event_type", .text "step.start"), ("index", .natural 0),
  ("step", .object [
    ("type", .text "function_call"),
    ("id", .text "g-0"), ("name", .text "get_weather")])]

def gDelta (fragment : String) : Value := .object [
  ("event_type", .text "step.delta"), ("index", .natural 0),
  ("delta", .object [
    ("type", .text "arguments"),
    ("partial_arguments", .text fragment)])]

def gFinished : Value := .object [
  ("event_type", .text "interaction.completed")]

def gTrace : List Value := [
  gBegin, gDelta "{\"city\":\"", gDelta "Hanoi\"}", gFinished]

#guard ready (GlobalFraming.runFor gemini validArgs "0" gTrace) ==
  some ("g-0", "get_weather", hanoi)
#guard (ready (GlobalFraming.runFor gemini validArgs "0" (gTrace.take 3))).isNone

-- The Gemini JS documentation also allows `interaction.complete`.
-- A changed declarative marker handles this WITHOUT an engine modification.
def geminiAlternative : GlobalFraming.Rule :=
  { gemini with
    finishAllWhen := [⟨[.field "event_type"], .text "interaction.complete"⟩] }

def gAlternativeEnd : Value := .object [
  ("event_type", .text "interaction.complete")]

#guard ready (GlobalFraming.runFor geminiAlternative validArgs "0"
  [gBegin, gDelta hanoi, gAlternativeEnd]) ==
    some ("g-0", "get_weather", hanoi)

def gBeginAt (index : Nat) (id : String) : Value := .object [
  ("event_type", .text "step.start"), ("index", .natural index),
  ("step", .object [
    ("type", .text "function_call"),
    ("id", .text id), ("name", .text "get_weather")])]

def gDeltaAt (index : Nat) (fragment : String) : Value := .object [
  ("event_type", .text "step.delta"), ("index", .natural index),
  ("delta", .object [
    ("type", .text "arguments"),
    ("partial_arguments", .text fragment)])]

def gInterleaved : List Value := [
  gBeginAt 0 "gemini-0",
  gBeginAt 1 "gemini-1",
  gDeltaAt 1 paris,
  gDeltaAt 0 hanoi,
  gFinished]

#guard ready (GlobalFraming.runFor gemini validArgs "0" gInterleaved) ==
  some ("gemini-0", "get_weather", hanoi)
#guard ready (GlobalFraming.runFor gemini validArgs "1" gInterleaved) ==
  some ("gemini-1", "get_weather", paris)

end Experiment1.StreamProviders
