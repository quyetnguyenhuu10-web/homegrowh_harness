import experment_1.ToolCall
import experment_1.ToolProjection

/-!
# Declarative framing: raw wire event -> per-call tool fragments

A marker is now an *arbitrary conjunction of field comparisons*. A provider
definition supplies the beginning, argument-delta, and ending predicates,
plus the paths carrying identity, routing key, and argument fragments.

The interpreter has no hardcoded OpenAI/Anthropic event names or field paths.
Events matching multiple phases are errors, not silently guessed.

The state machine operates on one call key at a time. A dispatcher must route
interleaved calls into independent states using the extracted key.
-/

namespace Experiment1.Wire

abbrev Value := ToolProjection.Value
abbrev Path := ToolProjection.Path

structure Condition where
  path : Path
  equals : Value
  deriving Repr

def matchesConditions (conditions : List Condition) (wire : Value) : Bool :=
  !conditions.isEmpty &&
    conditions.all (fun condition =>
      ToolProjection.get wire condition.path == some condition.equals)

structure Rule where
  beginWhen : List Condition
  fragmentWhen : List Condition
  endWhen : List Condition
  keyPath : Path
  idPath : Path
  namePath : Path
  fragmentPath : Path
  deriving Repr

inductive DecodeError where
  | ambiguousMarkers
  | missingRequiredField
  deriving Repr, BEq, DecidableEq

structure Tagged where
  key : String
  event : ToolCall.Event
  deriving Repr, BEq, DecidableEq

def requiredText (wire : Value) (path : Path) :
    Except DecodeError String :=
  match ToolProjection.getText wire path with
  | some text => .ok text
  | none => .error .missingRequiredField

def requiredKey (wire : Value) (path : Path) :
    Except DecodeError String :=
  match ToolProjection.getKey wire path with
  | some text => .ok text
  | none => .error .missingRequiredField

def ambiguous (rule : Rule) (wire : Value) : Bool :=
  let begin := matchesConditions rule.beginWhen wire
  let fragment := matchesConditions rule.fragmentWhen wire
  let ending := matchesConditions rule.endWhen wire
  (begin && fragment) || (begin && ending) || (fragment && ending)

def decode (rule : Rule) (wire : Value) :
    Except DecodeError (Option Tagged) :=
  if ambiguous rule wire then .error .ambiguousMarkers
  else if matchesConditions rule.beginWhen wire then do
    let key ← requiredKey wire rule.keyPath
    let id ← requiredText wire rule.idPath
    let name ← requiredText wire rule.namePath
    pure (some ⟨key, .identity id name⟩)
  else if matchesConditions rule.fragmentWhen wire then do
    let key ← requiredKey wire rule.keyPath
    let fragment ← requiredText wire rule.fragmentPath
    pure (some ⟨key, .arguments fragment⟩)
  else if matchesConditions rule.endWhen wire then do
    let key ← requiredKey wire rule.keyPath
    pure (some ⟨key, .finish⟩)
  else .ok none

-- Ambiguous DSL selectors cannot silently reinterpret an event.
theorem ambiguous_rejected (rule : Rule) (wire : Value)
    (h : ambiguous rule wire = true) :
    decode rule wire = .error .ambiguousMarkers := by
  simp [decode, h]

-- Unrelated text/reasoning/SSE events have no tool-call effect.
theorem unrelated_event_ignored (rule : Rule) (wire : Value)
    (hb : matchesConditions rule.beginWhen wire = false)
    (hf : matchesConditions rule.fragmentWhen wire = false)
    (he : matchesConditions rule.endWhen wire = false) :
    decode rule wire = .ok none := by
  simp [decode, ambiguous, hb, hf, he]

def stepFor (selectedKey : String) (mode : ToolCall.CommitMode)
    (validate : String → Bool) (state : ToolCall.State validate)
    (event : Tagged) : Except ToolCall.ParseError (ToolCall.State validate) :=
  if event.key == selectedKey then
    ToolCall.step mode validate state event.event
  else .ok state

-- Even interleaved tool streams cannot mutate the selected call when
-- provider-supplied routing keys are stable and unique.
theorem other_key_does_not_mutate (selectedKey : String)
    (mode : ToolCall.CommitMode) (validate : String → Bool)
    (state : ToolCall.State validate) (event : Tagged)
    (different : event.key ≠ selectedKey) :
    stepFor selectedKey mode validate state event = .ok state := by
  simp [stepFor, different]

end Experiment1.Wire
