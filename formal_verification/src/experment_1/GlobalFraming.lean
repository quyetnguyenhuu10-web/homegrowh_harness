import experment_1.Wire

/-!
# Configurable global completion for streams without per-tool end events.

Gemini Interactions, for instance, may finish an interaction after multiple
function-call steps. A global completion event must be applied to all *known*
per-call states; it must not manufacture an unknown call.

The primitive does not know provider names or fixed event fields.
-/

namespace Experiment1.GlobalFraming

abbrev Value := ToolProjection.Value

structure Rule where
  innerRule : Wire.Rule
  finishAllWhen : List Wire.Condition
  deriving Repr

inductive Frame where
  | item (tagged : Wire.Tagged)
  | finishAll
  | irrelevant
  deriving Repr

def decode (rule : Rule) (wire : Value) :
    Except Wire.DecodeError Frame :=
  if Wire.matchesConditions rule.finishAllWhen wire then .ok .finishAll
  else
    match Wire.decode rule.innerRule wire with
    | .error error => .error error
    | .ok none => .ok .irrelevant
    | .ok (some item) => .ok (.item item)

theorem global_completion_recognized (rule : Rule) (wire : Value)
    (finished : Wire.matchesConditions rule.finishAllWhen wire = true) :
    decode rule wire = .ok .finishAll := by
  simp [decode, finished]

theorem unrelated_ignored (rule : Rule) (wire : Value)
    (notGlobal : Wire.matchesConditions rule.finishAllWhen wire = false)
    (notLocal : Wire.decode rule.innerRule wire = .ok none) :
    decode rule wire = .ok .irrelevant := by
  simp [decode, notGlobal, notLocal]

def runFor (rule : Rule) (validate : String → Bool)
    (key : String) (events : List Value) :
    Except String (ToolCall.State validate) :=
  events.foldlM (fun state event =>
    match decode rule event with
    | .error _ => .error "invalid event"
    | .ok .irrelevant => .ok state
    | .ok .finishAll =>
        match ToolCall.step .explicitEnd validate state .finish with
        | .ok next => .ok next
        | .error _ => .error "incomplete tool call"
    | .ok (.item tagged) =>
        match Wire.stepFor key .explicitEnd validate state tagged with
        | .ok next => .ok next
        | .error _ => .error "invalid tool fragment") {}

end Experiment1.GlobalFraming
