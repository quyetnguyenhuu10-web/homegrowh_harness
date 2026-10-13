import experment_1.Wire

/-!
# Representation independence of the streaming protocol interpreter

Theorem: if two arbitrary wire formats and their declarative rules decode to
the *same* canonical tagged event stream, the same engine yields the same
result for any tool key, validator and initial state.

No provider-specific name occurs in this proof. This is a conditional
correctness theorem: a DSL author still must provide accurate selectors.
-/

namespace Experiment1.ProtocolNeutrality

open Experiment1
abbrev Value := ToolProjection.Value

def normalize (rule : Wire.Rule) :
    List Value → Except Wire.DecodeError (List Wire.Tagged)
  | [] => .ok []
  | event :: rest => do
      let decoded ← Wire.decode rule event
      let tail ← normalize rule rest
      match decoded with
      | none => pure tail
      | some tagged => pure (tagged :: tail)

def interpretTagged (mode : ToolCall.CommitMode) (validate : String → Bool)
    (key : String) :
    List Wire.Tagged → ToolCall.State validate →
      Except ToolCall.ParseError (ToolCall.State validate)
  | [], state => .ok state
  | tagged :: rest, state =>
      (Wire.stepFor key mode validate state tagged).bind
        (interpretTagged mode validate key rest)

def interpret (rule : Wire.Rule) (mode : ToolCall.CommitMode)
    (validate : String → Bool) (key : String)
    (events : List Value) (initial : ToolCall.State validate) :
    Except String (ToolCall.State validate) :=
  match normalize rule events with
  | .error _ => .error "invalid wire event"
  | .ok canonical =>
      match interpretTagged mode validate key canonical initial with
      | .error _ => .error "invalid tool call"
      | .ok result => .ok result

theorem provider_independent
    (leftRule rightRule : Wire.Rule) (leftWire rightWire : List Value)
    (canonical : List Wire.Tagged)
    (mode : ToolCall.CommitMode) (validate : String → Bool)
    (key : String) (initial : ToolCall.State validate)
    (hLeft : normalize leftRule leftWire = .ok canonical)
    (hRight : normalize rightRule rightWire = .ok canonical) :
    interpret leftRule mode validate key leftWire initial =
      interpret rightRule mode validate key rightWire initial := by
  simp [interpret, hLeft, hRight]

theorem interpretTagged_append
    (mode : ToolCall.CommitMode) (validate : String → Bool)
    (key : String) (first second : List Wire.Tagged)
    (initial : ToolCall.State validate) :
    interpretTagged mode validate key (first ++ second) initial =
      (interpretTagged mode validate key first initial).bind
        (interpretTagged mode validate key second) := by
  induction first generalizing initial with
  | nil => rfl
  | cons head tail ih =>
      simp only [List.cons_append, interpretTagged]
      cases h : Wire.stepFor key mode validate initial head with
      | error err => rfl
      | ok next => exact ih next

-- Stronger than checking one unrelated event: arbitrary streams for other
-- tool indices cannot mutate the selected call, regardless of their length.
theorem all_other_keys_ignored
    (mode : ToolCall.CommitMode) (validate : String → Bool)
    (key : String) (events : List Wire.Tagged)
    (initial : ToolCall.State validate)
    (different : ∀ event ∈ events, event.key ≠ key) :
    interpretTagged mode validate key events initial = .ok initial := by
  induction events generalizing initial with
  | nil => rfl
  | cons head tail ih =>
      have hHead : head.key ≠ key := different head (by simp)
      have hTail : ∀ event ∈ tail, event.key ≠ key := by
        intro event member
        exact different event (by simp [member])
      simp only [interpretTagged]
      rw [Wire.other_key_does_not_mutate key mode validate initial head hHead]
      exact ih initial hTail

end Experiment1.ProtocolNeutrality
