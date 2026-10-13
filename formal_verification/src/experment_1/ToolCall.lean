import Init

/-!
# Experiment 1: provider-independent tool-call interpretation

A provider adapter may translate wire-specific JSON/SSE into `Event` values.
This machine never inspects the provider name or SSE field names.

`validate` is the protocol's supplied *decidable predicate* for a fully
assembled argument value (e.g. complete JSON object/array + schema).
The Lean kernel proves soundness **relative to this predicate**, not the
correctness of an arbitrary external JSON parser.
-/

namespace Experiment1.ToolCall

inductive CommitMode where
  | completeJson
  | explicitEnd
  deriving Repr, BEq, DecidableEq

inductive Event where
  | identity (id name : String)
  | arguments (fragment : String)
  | finish
  deriving Repr, BEq, DecidableEq

inductive ParseError where
  | conflictingIdentity
  | mutationAfterCommit
  | incompleteCall
  deriving Repr, BEq, DecidableEq

structure Draft where
  identity : Option (String × String) := none
  arguments : String := ""
  deriving Repr, BEq

-- There is no constructor for an invalid Ready call without explicitly
-- constructing proofs of all three preconditions.
structure Ready (validate : String → Bool) where
  id : String
  name : String
  arguments : String
  id_nonempty : id.isEmpty = false
  name_nonempty : name.isEmpty = false
  arguments_valid : validate arguments = true

def certify (validate : String → Bool) (draft : Draft) :
    Option (Ready validate) :=
  match draft.identity with
  | none => none
  | some (id, name) =>
      if hId : id.isEmpty = false then
        if hName : name.isEmpty = false then
          if hArgs : validate draft.arguments = true then
            some ⟨id, name, draft.arguments, hId, hName, hArgs⟩
          else none
        else none
      else none

structure State (validate : String → Bool) where
  draft : Draft := {}
  ready : Option (Ready validate) := none

def promote (mode : CommitMode) (validate : String → Bool)
    (draft : Draft) : State validate :=
  { draft
    ready := if mode == .completeJson then certify validate draft else none }

def step (mode : CommitMode) (validate : String → Bool)
    (state : State validate) (event : Event) :
    Except ParseError (State validate) :=
  match state.ready with
  | some _ =>
      match event with
      | .identity id name =>
          if state.draft.identity == some (id, name) then
            .ok state
          else .error .mutationAfterCommit
      | .arguments fragment =>
          if fragment == "" then .ok state
          else .error .mutationAfterCommit
      | .finish => .ok state
  | none =>
      match event with
      | .identity id name =>
          match state.draft.identity with
          | some old =>
              if old == (id, name) then .ok (promote mode validate state.draft)
              else .error .conflictingIdentity
          | none =>
              .ok (promote mode validate
                { state.draft with identity := some (id, name) })
      | .arguments fragment =>
          .ok (promote mode validate
            { state.draft with arguments := state.draft.arguments ++ fragment })
      | .finish =>
          match certify validate state.draft with
          | none => .error .incompleteCall
          | some call => .ok { state with ready := some call }

def consume (mode : CommitMode) (validate : String → Bool) :
    List Event → State validate → Except ParseError (State validate)
  | [], state => .ok state
  | event :: rest, state =>
      (step mode validate state event).bind (consume mode validate rest)

-- A ready call's id/name/arguments always satisfy the configured guard.
theorem ready_has_valid_arguments (validate : String → Bool)
    (call : Ready validate) :
    validate call.arguments = true := call.arguments_valid

theorem ready_has_identity (validate : String → Bool)
    (call : Ready validate) :
    call.id.isEmpty = false ∧ call.name.isEmpty = false :=
  ⟨call.id_nonempty, call.name_nonempty⟩

-- After finalization, there are no successful transitions that change a call.
theorem frozen_is_immutable
    (mode : CommitMode) (validate : String → Bool)
    (draft : Draft) (call : Ready validate)
    (event : Event) (next : State validate)
    (h : step mode validate { draft := draft, ready := some call } event = .ok next) :
    next.ready = some call := by
  cases event with
  | finish =>
      simp [step] at h
      subst next
      rfl
  | identity id name =>
      by_cases eq : draft.identity == some (id, name)
      · simp [step, eq] at h
        subst next
        rfl
      · simp [step, eq] at h
  | arguments fragment =>
      by_cases eq : fragment == ""
      · simp [step, eq] at h
        subst next
        rfl
      · simp [step, eq] at h

-- In explicit-end mode, a complete-looking prefix cannot commit early.
theorem explicit_end_argument_no_commit
    (validate : String → Bool) (draft : Draft) (fragment : String) :
    step .explicitEnd validate { draft := draft, ready := none }
      (.arguments fragment) =
      .ok { draft := { draft with arguments := draft.arguments ++ fragment },
            ready := none } := by
  rfl

theorem explicit_end_identity_no_commit
    (validate : String → Bool) (draft : Draft)
    (id name : String) (next : State validate)
    (h : step .explicitEnd validate { draft := draft, ready := none }
      (.identity id name) = .ok next) :
    next.ready = none := by
  cases previous : draft.identity with
  | none =>
      simp [step, promote, previous] at h
      cases h
      rfl
  | some old =>
      by_cases same : old == (id, name)
      · simp [step, promote, previous, same] at h
        cases h
        rfl
      · simp [step, previous, same] at h

theorem explicit_end_nonfinish_no_commit
    (validate : String → Bool) (draft : Draft)
    (event : Event) (next : State validate)
    (nonfinish : event ≠ .finish)
    (h : step .explicitEnd validate { draft := draft, ready := none }
      event = .ok next) :
    next.ready = none := by
  cases event with
  | finish => contradiction
  | identity id name =>
      exact explicit_end_identity_no_commit validate draft id name next h
  | arguments fragment =>
      rw [explicit_end_argument_no_commit] at h
      cases h
      rfl

-- For *every* finite prefix without a finish marker, a successful evaluation
-- cannot produce a ready call. This is stronger than testing sample traces.
theorem explicit_end_prefix_never_ready
    (validate : String → Bool) (events : List Event)
    (noFinish : ∀ event ∈ events, event ≠ .finish)
    (draft : Draft) (final : State validate)
    (h : consume .explicitEnd validate events
      { draft := draft, ready := none } = .ok final) :
    final.ready = none := by
  induction events generalizing draft with
  | nil =>
      simp [consume] at h
      cases h
      rfl
  | cons event rest ih =>
      have headNotFinish : event ≠ .finish :=
        noFinish event (by simp)
      have restNotFinish : ∀ item ∈ rest, item ≠ .finish := by
        intro item member
        exact noFinish item (by simp [member])
      cases transition : step .explicitEnd validate
          { draft := draft, ready := none } event with
      | error err =>
          simp only [consume, transition] at h
          cases h
      | ok intermediate =>
          have noEarly := explicit_end_nonfinish_no_commit
            validate draft event intermediate headNotFinish transition
          cases intermediate with
          | mk innerDraft innerReady =>
              simp only at noEarly
              subst innerReady
              have remaining : consume .explicitEnd validate rest
                  { draft := innerDraft, ready := none } = .ok final := by
                simpa [consume, transition] using h
              exact ih restNotFinish innerDraft remaining

-- Changing the transport's fragment boundaries does not change meaning for
-- explicit-end mode, provided it preserves the byte order and finish marker.
theorem explicit_end_segmentation_independent
    (validate : String → Bool) (draft : Draft) (first second : String) :
    (step .explicitEnd validate { draft := draft, ready := none }
       (.arguments first)).bind
         (fun s => step .explicitEnd validate s (.arguments second)) =
    step .explicitEnd validate { draft := draft, ready := none }
      (.arguments (first ++ second)) := by
  rw [explicit_end_argument_no_commit]
  simp only [Except.bind]
  rw [explicit_end_argument_no_commit]
  rw [explicit_end_argument_no_commit]
  simp [String.append_assoc]

-- The streaming interpreter is associative across event-list partitions.
-- So transport chunks can be batched differently *without reordering events*.
theorem consume_append
    (mode : CommitMode) (validate : String → Bool)
    (first second : List Event) (state : State validate) :
    consume mode validate (first ++ second) state =
      (consume mode validate first state).bind
        (consume mode validate second) := by
  induction first generalizing state with
  | nil => rfl
  | cons event rest ih =>
      simp only [List.cons_append, consume]
      cases h : step mode validate state event with
      | error e => rfl
      | ok after =>
          exact ih after

end Experiment1.ToolCall
