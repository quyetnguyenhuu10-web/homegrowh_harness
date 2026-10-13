import experment_1.Wire

/-!
# An additional *generic primitive* for batched streaming deltas

OpenAI Chat Completions, DeepSeek Chat Completions and some compatible APIs
embed many indexed tool-call deltas in one event. They often finish the
*choice*, not each tool individually.

This evaluator describes the collection path, relative call fields and a
global finish predicate. All provider-specific names belong to `Rule`.
-/

namespace Experiment1.BatchFraming

abbrev Value := ToolProjection.Value
abbrev Path := ToolProjection.Path

structure Rule where
  listPath : Path
  keyPath : Path
  idPath : Path
  namePath : Path
  argumentPath : Path
  finishWhen : List Wire.Condition
  deriving Repr

inductive Batch where
  | fragment (calls : List Wire.Tagged)
  | finishAll
  | irrelevant
  deriving Repr

inductive DecodeError where
  | invalidCollection
  | missingKey
  | partialIdentity
  deriving Repr, BEq

-- A single tool-call fragment may include identity AND argument bytes.
-- The engine emits both in that order, without assuming any concrete path.
def decodeCall (rule : Rule) (call : Value) :
    Except DecodeError (List Wire.Tagged) := do
  let some key := ToolProjection.getKey call rule.keyPath
    | throw .missingKey
  let id := ToolProjection.getText call rule.idPath
  let name := ToolProjection.getText call rule.namePath
  let identity ← match id, name with
    | some id, some name =>
        pure [Wire.Tagged.mk key (.identity id name)]
    | none, none => pure []
    | _, _ => throw .partialIdentity
  let fragments := match ToolProjection.getText call rule.argumentPath with
    | some bytes => [Wire.Tagged.mk key (.arguments bytes)]
    | none => []
  pure (identity ++ fragments)

theorem missing_key_rejected (rule : Rule) (call : Value)
    (missing : ToolProjection.getKey call rule.keyPath = none) :
    decodeCall rule call = .error .missingKey := by
  simp [decodeCall, missing]
  rfl

def decode (rule : Rule) (wire : Value) :
    Except DecodeError Batch :=
  if Wire.matchesConditions rule.finishWhen wire then .ok .finishAll
  else
    match ToolProjection.get wire rule.listPath with
    | none => .ok .irrelevant
    | some (.array elements) => do
        let parts ← elements.mapM (decodeCall rule)
        pure (.fragment parts.flatten)
    | some _ => .error .invalidCollection

theorem finish_marker_recognized (rule : Rule) (wire : Value)
    (marked : Wire.matchesConditions rule.finishWhen wire = true) :
    decode rule wire = .ok .finishAll := by
  simp [decode, marked]

-- Fail closed if a protocol declares a collection but the wire sends a
-- scalar (e.g. a malformed tool_calls object).
theorem wrong_collection_rejected (rule : Rule) (wire : Value)
    (noFinish : Wire.matchesConditions rule.finishWhen wire = false)
    (scalar : Value)
    (wrong : (∀ elements, scalar ≠ .array elements))
    (found : ToolProjection.get wire rule.listPath = some scalar) :
    decode rule wire = .error .invalidCollection := by
  simp [decode, noFinish, found]

-- A message without the declared collection or finish marker has no effect.
theorem unrelated_ignored (rule : Rule) (wire : Value)
    (noFinish : Wire.matchesConditions rule.finishWhen wire = false)
    (missing : ToolProjection.get wire rule.listPath = none) :
    decode rule wire = .ok .irrelevant := by
  simp [decode, noFinish, missing]

-- One interpreter for arbitrary provider-supplied rules, target call keys,
-- and validator. Global finish applies only to a known call key's state.
def runFor (rule : Rule) (validate : String → Bool)
    (key : String) (wire : List Value) :
    Except String (ToolCall.State validate) :=
  wire.foldlM (fun state event =>
    match decode rule event with
    | .error _ => .error "batch decode failure"
    | .ok .irrelevant => .ok state
    | .ok .finishAll =>
        match ToolCall.step .explicitEnd validate state .finish with
        | .ok next => .ok next
        | .error _ => .error "tool call cannot finish"
    | .ok (.fragment deltas) =>
        deltas.foldlM (fun previous tagged =>
          match Wire.stepFor key .explicitEnd validate previous tagged with
          | .ok next => .ok next
          | .error _ => .error "tool fragment failure") state) {}

end Experiment1.BatchFraming
