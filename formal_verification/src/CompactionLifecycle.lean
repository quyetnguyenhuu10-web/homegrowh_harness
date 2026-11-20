import Init

/-!
# Session compaction lifecycle (request boundary model)

`history` contains completed requests. `current` contains all events from the
request in progress, including user input, model tool calls and tool results.
Compaction may replace only `history` with a summary and must retain `current`
byte-for-byte at the abstract message level and in the same order.

The summary's `sourceIds` is *ghost provenance* for the formal model: a record
of which original message IDs were covered, not text that a production
summarizer is required to persist. `summaryText` is opaque, so these proofs
do not assert that the lossy text can reconstruct prior message bodies. They
establish exact preservation of the active request and coverage/uniqueness
of historical message identities under the stated transition rules.

The checkpoint is an abstract, exact serialization boundary. This file does
not verify the actual SQLite codec, disk writes, or Session V2 implementation.
-/

namespace CompactionLifecycle

structure Message where
  id : Nat
  kind : String
  body : String
  deriving Repr, BEq, DecidableEq

inductive Entry where
  | message (value : Message)
  | summary (sourceIds : List Nat) (summaryText : String)
  deriving Repr, BEq, DecidableEq

def Entry.originIds : Entry → List Nat
  | .message value => [value.id]
  | .summary ids _ => ids

def originIds (entries : List Entry) : List Nat :=
  entries.flatMap Entry.originIds

structure State where
  history : List Entry
  current : List Entry
  deriving Repr, BEq, DecidableEq

def effective (s : State) : List Entry := s.history ++ s.current

-- A summary is computed only from completed history. The current request is
-- retained verbatim, even when compaction runs after receiving tool results.
def compact (s : State) (summaryText : String) : State :=
  { history := [Entry.summary (originIds s.history) summaryText],
    current := s.current }

def summarySourceIds : List Entry → Option (List Nat)
  | [Entry.summary ids _] => some ids
  | _ => none

theorem compact_summarizes_only_history (s : State) (text : String) :
    summarySourceIds (compact s text).history = some (originIds s.history) := rfl

theorem compact_keeps_current_exact (s : State) (text : String) :
    (compact s text).current = s.current := rfl

theorem compact_effective_shape (s : State) (text : String) :
    effective (compact s text) =
      [Entry.summary (originIds s.history) text] ++ s.current := rfl

-- If request IDs are distinct from older history IDs, no active request
-- event can enter the source of the newly generated historical summary.
theorem summary_excludes_active_request_ids (s : State) (text : String)
    (disjoint : ∀ id, id ∈ originIds s.current → id ∉ originIds s.history) :
    ∀ ids, summarySourceIds (compact s text).history = some ids →
      ∀ id ∈ originIds s.current, id ∉ ids := by
  intro ids hids id hcurrent
  have heq : originIds s.history = ids := by
    simpa [compact_summarizes_only_history] using hids
  rw [← heq]
  exact disjoint id hcurrent

theorem originIds_append (left right : List Entry) :
    originIds (left ++ right) = originIds left ++ originIds right := by
  simp [originIds, List.flatMap_append]

-- Each original ID appears in the same position and with the same
-- multiplicity across a compaction, including in repeated compactions.
theorem compact_preserves_origin_ids (s : State) (text : String) :
    originIds (effective (compact s text)) = originIds (effective s) := by
  simp [effective, compact, originIds_append, originIds, Entry.originIds]

theorem compact_preserves_count (s : State) (text : String) (id : Nat) :
    (originIds (effective (compact s text))).count id =
      (originIds (effective s)).count id := by
  rw [compact_preserves_origin_ids]

theorem compact_preserves_no_duplicates (s : State) (text : String)
    (unique : (originIds (effective s)).Nodup) :
    (originIds (effective (compact s text))).Nodup := by
  rw [compact_preserves_origin_ids]
  exact unique

theorem compact_twice_preserves_origin_ids (s : State) (first second : String) :
    originIds (effective (compact (compact s first) second)) =
      originIds (effective s) := by
  calc
    originIds (effective (compact (compact s first) second)) =
        originIds (effective (compact s first)) := compact_preserves_origin_ids _ _
    _ = originIds (effective s) := compact_preserves_origin_ids _ _

-- Record the entire request prefix so far. This may include model/tool traffic.
def record (s : State) (messages : List Message) : State :=
  { s with current := s.current ++ messages.map Entry.message }

theorem record_keeps_history (s : State) (messages : List Message) :
    (record s messages).history = s.history := rfl

theorem record_appends_current (s : State) (messages : List Message) :
    (record s messages).current = s.current ++ messages.map Entry.message := rfl

theorem message_origin_ids (messages : List Message) :
    originIds (messages.map Entry.message) = messages.map Message.id := by
  induction messages with
  | nil => rfl
  | cons m rest ih =>
      simp [originIds, Entry.originIds] at ih ⊢
      exact ih

theorem record_extends_origin_ids (s : State) (messages : List Message) :
    originIds (effective (record s messages)) =
      originIds (effective s) ++ messages.map Message.id := by
  have hshape : effective (record s messages) =
      effective s ++ messages.map Entry.message := by
    simp [effective, record, List.append_assoc]
  rw [hshape, originIds_append, message_origin_ids]

-- End of request: all its events become completed history. A later new
-- session starts with no active request. The effective prefix is unchanged.
def finishTurn (s : State) : State :=
  { history := effective s, current := [] }

theorem finish_clears_current (s : State) : (finishTurn s).current = [] := rfl

theorem finish_preserves_effective (s : State) :
    effective (finishTurn s) = effective s := by
  simp [finishTurn, effective]

theorem finish_preserves_origin_ids (s : State) :
    originIds (effective (finishTurn s)) = originIds (effective s) := by
  rw [finish_preserves_effective]

-- A checkpoint stores both authoritative partitions, not merely the
-- rendered summary. Exact round-trip is an explicit assumption of this codec.
structure Checkpoint where
  completed : List Entry
  pending : List Entry
  deriving Repr, BEq, DecidableEq

def checkpoint (s : State) : Checkpoint :=
  { completed := s.history, pending := s.current }

def restore (saved : Checkpoint) : State :=
  { history := saved.completed, current := saved.pending }

theorem restore_checkpoint (s : State) : restore (checkpoint s) = s := by
  cases s
  rfl

theorem restart_preserves_effective (s : State) :
    effective (restore (checkpoint s)) = effective s := by
  rw [restore_checkpoint]

theorem restart_after_compaction (s : State) (text : String) :
    effective (restore (checkpoint (compact s text))) =
      effective (compact s text) := restart_preserves_effective _

theorem restart_retains_pending_tool_results (s : State) (text : String) :
    (restore (checkpoint (compact s text))).current = s.current := by
  rw [restore_checkpoint, compact_keeps_current_exact]

theorem restart_after_finish (s : State) :
    effective (restore (checkpoint (finishTurn s))) = effective s := by
  rw [restart_preserves_effective, finish_preserves_effective]

-- The special native event has the exact session event fields. The `messages`
-- payload contains all current messages in their original order. `loop_id`
-- correlates the summary and snapshot with the same provider request loop.
structure SessionCurrentData where
  version : Nat
  phase : String
  special : Bool
  loop_id : String
  messages : List Entry
  deriving Repr, BEq, DecidableEq

structure SessionCurrentEvent where
  source : String
  «type» : String
  data : SessionCurrentData
  deriving Repr, BEq, DecidableEq

def currentSnapshotEvent (loopId : String) (current : List Entry) :
    SessionCurrentEvent :=
  { source := "sessions_v2",
    «type» := "compaction_session_current",
    data := { version := 1, phase := "compaction", special := true,
              loop_id := loopId, messages := current } }

theorem snapshot_event_contract (loopId : String) (current : List Entry) :
    (currentSnapshotEvent loopId current).source = "sessions_v2" ∧
    (currentSnapshotEvent loopId current).«type» = "compaction_session_current" ∧
    (currentSnapshotEvent loopId current).data.version = 1 ∧
    (currentSnapshotEvent loopId current).data.phase = "compaction" ∧
    (currentSnapshotEvent loopId current).data.special = true ∧
    (currentSnapshotEvent loopId current).data.loop_id = loopId ∧
    (currentSnapshotEvent loopId current).data.messages = current := by
  simp [currentSnapshotEvent]

inductive NativeEvent where
  | summaryFinished (loopId : String) (history : List Entry)
  | compactionSessionCurrent (event : SessionCurrentEvent)
  | providerDataPhaseRequest (loopId : String) (effectivePrefix : List Entry)
  | continuationResponse (loopId : String) (effectivePrefix : List Entry)
  deriving Repr, BEq, DecidableEq

-- The native producer must already have proof that the provider actually
-- emitted output. Authorization/evidence acquisition is outside this model.
inductive ModelOutputEvidence where
  | textToken
  | toolCall
  deriving Repr, BEq, DecidableEq

def producerCompactionEvents (loopId : String) (s : State)
    (text : String) (_evidence : ModelOutputEvidence) : List NativeEvent :=
  let compacted := compact s text
  [ .summaryFinished loopId compacted.history,
    .compactionSessionCurrent (currentSnapshotEvent loopId compacted.current) ]

-- If no model token/tool call was observed, the native pair is never emitted.
def emitIfModelOutput (evidence : Option ModelOutputEvidence)
    (loopId : String) (s : State) (text : String) : List NativeEvent :=
  match evidence with
  | none => []
  | some witnessed => producerCompactionEvents loopId s text witnessed

def snapshotCount : List NativeEvent → Nat
  | [] => 0
  | .compactionSessionCurrent _ :: rest => snapshotCount rest + 1
  | _ :: rest => snapshotCount rest

theorem no_proof_emits_nothing (loopId : String) (s : State) (text : String) :
    emitIfModelOutput none loopId s text = [] := rfl

theorem proven_output_emits_snapshot_once (proof : ModelOutputEvidence)
    (loopId : String) (s : State) (text : String) :
    snapshotCount (emitIfModelOutput (some proof) loopId s text) = 1 := rfl

theorem unproven_output_emits_no_snapshot (loopId : String) (s : State)
    (text : String) :
    snapshotCount (emitIfModelOutput none loopId s text) = 0 := rfl

-- Order: summary finished, explicit current snapshot, provider data request,
-- then its response. This ordering is fixed even when current contains tools.
def producerContinuationTrace (loopId : String) (s : State)
    (text : String) (proof : ModelOutputEvidence) : List NativeEvent :=
  producerCompactionEvents loopId s text proof ++
    [.providerDataPhaseRequest loopId (effective (compact s text)),
     .continuationResponse loopId (effective (compact s text))]

theorem summary_then_snapshot_before_continuation (loopId : String)
    (s : State) (text : String) (proof : ModelOutputEvidence) :
    producerContinuationTrace loopId s text proof =
      [ .summaryFinished loopId [Entry.summary (originIds s.history) text],
        .compactionSessionCurrent (currentSnapshotEvent loopId s.current),
        .providerDataPhaseRequest loopId (effective (compact s text)),
        .continuationResponse loopId (effective (compact s text)) ] := rfl

-- The consumer accepts only the exact two-event sequence and the exact
-- schema and loop ID. It cannot infer a missing snapshot from old tool events.
def replayCompactionEvents : List NativeEvent → Option State
  | [.summaryFinished loopId history, .compactionSessionCurrent event] =>
      if event = currentSnapshotEvent loopId event.data.messages then
        some { history, current := event.data.messages }
      else none
  | _ => none

theorem missing_snapshot_rejected (loopId : String) (history : List Entry) :
    replayCompactionEvents [.summaryFinished loopId history] = none := rfl

theorem swapped_events_rejected (loopId : String)
    (history current : List Entry) :
    replayCompactionEvents
      [.compactionSessionCurrent (currentSnapshotEvent loopId current),
       .summaryFinished loopId history] = none := rfl

theorem mismatched_loop_rejected (first second : String)
    (history current : List Entry) (different : first ≠ second) :
    replayCompactionEvents
      [.summaryFinished first history,
       .compactionSessionCurrent (currentSnapshotEvent second current)] = none := by
  have reverse : second ≠ first := Ne.symm different
  simp [replayCompactionEvents, currentSnapshotEvent, reverse]

-- The consumer receives precisely the original post-compaction state.
theorem replay_producer_events_exact (loopId : String) (s : State)
    (text : String) (proof : ModelOutputEvidence) :
    replayCompactionEvents (producerCompactionEvents loopId s text proof) =
      some (compact s text) := by
  simp [replayCompactionEvents, producerCompactionEvents, currentSnapshotEvent, compact]

def checkpointFromEvents (events : List NativeEvent) : Option Checkpoint :=
  (replayCompactionEvents events).map checkpoint

def restoreFromEvents (events : List NativeEvent) : Option State :=
  (checkpointFromEvents events).map restore

theorem replay_exact_checkpoint (loopId : String) (s : State)
    (text : String) (proof : ModelOutputEvidence) :
    checkpointFromEvents (producerCompactionEvents loopId s text proof) =
      some (checkpoint (compact s text)) := by
  simp [checkpointFromEvents, replay_producer_events_exact]

theorem replay_checkpoint_restores_exact (loopId : String) (s : State)
    (text : String) (proof : ModelOutputEvidence) :
    restoreFromEvents (producerCompactionEvents loopId s text proof) =
      some (compact s text) := by
  simp [restoreFromEvents, replay_exact_checkpoint, restore_checkpoint]

theorem replay_checkpoint_has_exact_current (loopId : String) (s : State)
    (text : String) (proof : ModelOutputEvidence) :
    (restoreFromEvents (producerCompactionEvents loopId s text proof)).map State.current =
      some s.current := by
  rw [replay_checkpoint_restores_exact]
  simp [compact_keeps_current_exact]

-- The two compaction boundaries have different active-request partitions:
-- session entry has an empty current; after tool results it contains the
-- whole active request and must survive compaction exactly.
def compactAtSessionEntry (completed : List Entry) (text : String) : State :=
  compact { history := completed, current := [] } text

theorem session_entry_has_no_current (completed : List Entry) (text : String) :
    (compactAtSessionEntry completed text).current = [] := rfl

theorem session_entry_summarizes_completed (completed : List Entry) (text : String) :
    summarySourceIds (compactAtSessionEntry completed text).history =
      some (originIds completed) := rfl

theorem after_tool_results_preserve_current (s : State)
    (messages : List Message) (text : String) :
    (compact (record s messages) text).current =
      s.current ++ messages.map Entry.message := by
  rw [compact_keeps_current_exact, record_appends_current]

theorem next_turn_may_summarize_completed_request (s : State) (text : String) :
    summarySourceIds (compact (finishTurn s) text).history =
      some (originIds (effective s)) := by
  rw [compact_summarizes_only_history]
  rfl

def maybeCompact (s : State) (shouldCompact : Bool) (text : String) : State :=
  if shouldCompact then compact s text else s

theorem maybe_compact_preserves_origin_ids (s : State)
    (shouldCompact : Bool) (text : String) :
    originIds (effective (maybeCompact s shouldCompact text)) =
      originIds (effective s) := by
  cases shouldCompact with
  | false => rfl
  | true => exact compact_preserves_origin_ids _ _

-- A completed turn may compact after its active tool results, then commit.
def executeTurn (s : State) (messages : List Message)
    (shouldCompact : Bool) (text : String) : State :=
  finishTurn (maybeCompact (record s messages) shouldCompact text)

theorem execute_turn_preserves_origin_ids (s : State) (messages : List Message)
    (shouldCompact : Bool) (text : String) :
    originIds (effective (executeTurn s messages shouldCompact text)) =
      originIds (effective s) ++ messages.map Message.id := by
  calc
    originIds (effective (executeTurn s messages shouldCompact text)) =
        originIds (effective (maybeCompact (record s messages) shouldCompact text)) := by
          rw [executeTurn, finish_preserves_effective]
    _ = originIds (effective (record s messages)) :=
      maybe_compact_preserves_origin_ids _ _ _
    _ = originIds (effective s) ++ messages.map Message.id :=
      record_extends_origin_ids _ _

structure Turn where
  messages : List Message
  compactAfterResults : Bool
  summaryText : String

def runTurns (s : State) : List Turn → State
  | [] => s
  | turn :: rest =>
      runTurns (executeTurn s turn.messages turn.compactAfterResults turn.summaryText) rest

def turnOriginIds (turns : List Turn) : List Nat :=
  turns.flatMap (fun t => t.messages.map Message.id)

-- Arbitrarily many completed turns, with zero, one or many compactions,
-- preserve the exact ordered ID trace of every new message.
theorem run_turns_no_loss_or_duplication (s : State) (turns : List Turn) :
    originIds (effective (runTurns s turns)) =
      originIds (effective s) ++ turnOriginIds turns := by
  induction turns generalizing s with
  | nil => simp [runTurns, turnOriginIds]
  | cons turn rest ih =>
      calc
        originIds (effective (runTurns s (turn :: rest))) =
            originIds (effective
              (runTurns (executeTurn s turn.messages turn.compactAfterResults turn.summaryText)
                rest)) := rfl
        _ = originIds (effective
              (executeTurn s turn.messages turn.compactAfterResults turn.summaryText)) ++
              turnOriginIds rest := ih _
        _ = (originIds (effective s) ++ turn.messages.map Message.id) ++
              turnOriginIds rest := by
                rw [execute_turn_preserves_origin_ids]
        _ = originIds (effective s) ++ turnOriginIds (turn :: rest) := by
              simp [turnOriginIds, List.append_assoc]

theorem run_turns_preserves_unique_ids (s : State) (turns : List Turn)
    (unique : (originIds (effective s) ++ turnOriginIds turns).Nodup) :
    (originIds (effective (runTurns s turns))).Nodup := by
  rw [run_turns_no_loss_or_duplication]
  exact unique

/-!
## Context accounting at the native Request boundary

Before any provider result, the checkpoint may be an estimate of restored
history and fixed context. Once a provider Request finishes, the exact usage
*replaces* that checkpoint; it is not combined with the old history estimate.
Model output (including tool calls) is already included in provider usage.
Only local additions after the response (tool results and queued user input)
contribute to the next Request's estimated delta.

This is a pure numerical model of Session V2's accounting transition. The
native integration test checks the corresponding C++ transitions separately.
-/
structure ContextAccounting where
  checkpoint : Nat
  localDelta : Nat
  deriving Repr, BEq, DecidableEq

def contextTotal (accounting : ContextAccounting) : Nat :=
  accounting.checkpoint + accounting.localDelta

def providerCompleted (_previous : ContextAccounting) (providerExact : Nat) :
    ContextAccounting :=
  { checkpoint := providerExact, localDelta := 0 }

def appendLocalResult (accounting : ContextAccounting) (estimated : Nat) :
    ContextAccounting :=
  { accounting with localDelta := accounting.localDelta + estimated }

def contextShouldCompact (accounting : ContextAccounting) (threshold : Nat) : Bool :=
  decide (contextTotal accounting > threshold)

theorem provider_replaces_prior_history_estimate
    (previous : ContextAccounting) (providerExact : Nat) :
    contextTotal (providerCompleted previous providerExact) = providerExact := by
  rfl

theorem post_response_usage_exact_plus_new_local
    (previous : ContextAccounting) (providerExact toolResultEstimate : Nat) :
    contextTotal (appendLocalResult (providerCompleted previous providerExact)
      toolResultEstimate) = providerExact + toolResultEstimate := by
  simp [contextTotal, appendLocalResult, providerCompleted]

theorem post_response_ignores_previous_estimate
    (first second : ContextAccounting) (providerExact toolResultEstimate : Nat) :
    contextTotal (appendLocalResult (providerCompleted first providerExact)
      toolResultEstimate) =
    contextTotal (appendLocalResult (providerCompleted second providerExact)
      toolResultEstimate) := by
  rfl

theorem additional_local_result_only_increases_delta
    (accounting : ContextAccounting) (first second : Nat) :
    contextTotal (appendLocalResult (appendLocalResult accounting first) second) =
      contextTotal accounting + first + second := by
  simp [contextTotal, appendLocalResult, Nat.add_assoc, Nat.add_left_comm, Nat.add_comm]

theorem compaction_after_provider_uses_exact_plus_local
    (previous : ContextAccounting) (exact localEstimate threshold : Nat) :
    contextShouldCompact
      (appendLocalResult (providerCompleted previous exact) localEstimate) threshold =
      decide (exact + localEstimate > threshold) := by
  simp [contextShouldCompact, contextTotal, appendLocalResult, providerCompleted]

-- Reopening a completed Session with an unchanged provider-visible prefix:
-- the old exact usage already covers fixed prompt, tool definitions, and the
-- completed provider output. No part of the old history is estimated again.
def reopenFromExact (providerExact newUserEstimate : Nat) : ContextAccounting :=
  { checkpoint := providerExact, localDelta := newUserEstimate }

theorem reopened_session_exact_plus_user (providerExact newUserEstimate : Nat) :
    contextTotal (reopenFromExact providerExact newUserEstimate) =
      providerExact + newUserEstimate := rfl

theorem reopened_session_independent_of_old_history_estimate
    (providerExact newUserEstimate oldHistoryEstimate fixedEstimate : Nat) :
    contextTotal (reopenFromExact providerExact newUserEstimate) =
      contextTotal (reopenFromExact providerExact newUserEstimate) +
        oldHistoryEstimate + fixedEstimate →
    oldHistoryEstimate + fixedEstimate = 0 := by
  intro h
  omega

theorem reopened_session_compaction_uses_exact_plus_user
    (providerExact newUserEstimate threshold : Nat) :
    contextShouldCompact (reopenFromExact providerExact newUserEstimate) threshold =
      decide (providerExact + newUserEstimate > threshold) := rfl

end CompactionLifecycle
