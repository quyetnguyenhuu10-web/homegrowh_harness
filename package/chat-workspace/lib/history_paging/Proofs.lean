import Init

/-!
  A small, deliberately generic model of durable display-row pagination.
  Production must also run differential/integration tests against SQLite:
  these theorems do not assert that SQL implements the model.
-/
namespace DesktopHistoryPaging

def older (rows : List Nat) (cursor limit : Nat) : List Nat :=
  ((rows.filter (· < cursor)).reverse.take limit).reverse

def newer (rows : List Nat) (cursor limit : Nat) : List Nat :=
  (rows.filter (· > cursor)).take limit

theorem older_sound {rows : List Nat} {cursor limit id : Nat}
    (h : id ∈ older rows cursor limit) : id ∈ rows ∧ id < cursor := by
  simp only [older, List.mem_reverse] at h
  have h' : id ∈ (rows.filter (· < cursor)).reverse := List.mem_of_mem_take h
  have h'' : id ∈ rows.filter (· < cursor) := by simpa using h'
  have result := List.mem_filter.mp h''
  simpa using result

theorem newer_sound {rows : List Nat} {cursor limit id : Nat}
    (h : id ∈ newer rows cursor limit) : id ∈ rows ∧ id > cursor := by
  have h' : id ∈ rows.filter (· > cursor) := List.mem_of_mem_take h
  have result := List.mem_filter.mp h'
  simpa using result

theorem older_bounded (rows : List Nat) (cursor limit : Nat) :
    (older rows cursor limit).length ≤ limit := by
  simp only [older, List.length_reverse, List.length_take]
  exact Nat.min_le_left _ _

theorem newer_bounded (rows : List Nat) (cursor limit : Nat) :
    (newer rows cursor limit).length ≤ limit := by
  simp only [newer, List.length_take]
  exact Nat.min_le_left _ _

-- Replay from a durable prefix checkpoint is identical to replaying the
-- entire ordered event stream, provided the prefix state was committed.
theorem incremental_replay_eq_full {Event State : Type}
    (apply : State → Event → State) (initial : State)
    (processed remaining : List Event) :
    (processed ++ remaining).foldl apply initial =
      remaining.foldl apply (processed.foldl apply initial) := by
  simp [List.foldl_append]

def commitState {α : Type} (successful : Bool) (before after : α) : α :=
  if successful then after else before

theorem failed_transaction_preserves_state {α : Type} (before after : α) :
    commitState false before after = before := by
  rfl

theorem successful_transaction_commits_state {α : Type} (before after : α) :
    commitState true before after = after := by
  rfl

-- A late tool result changes the projected payload, not the identity or
-- original ordering position of the tool snapshot.
structure Row where
  id : Nat
  position : Nat
  payload : Nat
  deriving DecidableEq

def updatePayload (rows : List Row) (id value : Nat) : List Row :=
  rows.map fun row => if row.id == id then { row with payload := value } else row

theorem late_update_preserves_id (rows : List Row) (id value : Nat) :
    (updatePayload rows id value).map Row.id = rows.map Row.id := by
  induction rows with
  | nil => rfl
  | cons row rest ih =>
    simp only [updatePayload, List.map_cons, List.map_map]
    split <;> simp_all [updatePayload]

theorem late_update_preserves_position (rows : List Row) (id value : Nat) :
    (updatePayload rows id value).map Row.position = rows.map Row.position := by
  induction rows with
  | nil => rfl
  | cons row rest ih =>
    simp only [updatePayload, List.map_cons, List.map_map]
    split <;> simp_all [updatePayload]

def cursorValid (indexedRevision sourceRevision : Nat) : Bool :=
  indexedRevision == sourceRevision

theorem historical_edit_rejects_stale_cursor {indexed source : Nat}
    (changed : indexed ≠ source) : cursorValid indexed source = false := by
  simp [cursorValid, changed]

-- Counterexample to paginating independent raw events as if they were rows:
-- the tool start can be inside a page while its completion is outside it.
inductive ToolEvent where
  | started
  | finished
  deriving DecidableEq

def toolCompleted (events : List ToolEvent) : Bool :=
  events.contains .finished

theorem raw_event_page_cannot_prove_tool_completion :
    toolCompleted [.started, .finished] = true ∧
    toolCompleted [.started] = false := by
  decide

/-!
  Incremental cache protocol: the event count acts as a continuity witness;
  durable position and mutation epoch are checked before any row upsert.
  This models the SQL transaction boundary, not SQLite's implementation.
-/
structure DurableCache where
  processed : Nat
  mutationEpoch : Nat
  records : List Row
  deriving DecidableEq

def validSuffix (processed through count : Nat) : Bool :=
  through == processed + count

theorem suffix_accepted_iff_exact (processed through count : Nat) :
    validSuffix processed through count = true ↔ through = processed + count := by
  simp [validSuffix]

theorem suffix_skipping_rejected (processed through count : Nat)
    (h : through ≠ processed + count) :
    validSuffix processed through count = false := by
  simp [validSuffix, h]

def updateRecord (records : List Row) (new : Row) : List Row :=
  if records.any (fun row => row.id == new.id) then
    records.map fun row => if row.id == new.id then
      { row with payload := new.payload } else row
  else records ++ [new]

def commitPage (state : DurableCache) (expected epoch through count : Nat)
    (updates : List Row) : DurableCache :=
  if state.processed == expected && state.mutationEpoch == epoch
      && validSuffix expected through count then
    DurableCache.mk through state.mutationEpoch (updates.foldl updateRecord state.records)
  else state

theorem checkpoint_mismatch_preserves_durable_state
    (s : DurableCache) (expected epoch through count : Nat) (updates : List Row)
    (h : s.processed ≠ expected) :
    commitPage s expected epoch through count updates = s := by
  simp [commitPage, h]

theorem mutation_epoch_mismatch_preserves_durable_state
    (s : DurableCache) (expected epoch through count : Nat) (updates : List Row)
    (h : s.mutationEpoch ≠ epoch) :
    commitPage s expected epoch through count updates = s := by
  simp [commitPage, h]

theorem noncontiguous_page_preserves_durable_state
    (s : DurableCache) (expected epoch through count : Nat) (updates : List Row)
    (h : through ≠ expected + count) :
    commitPage s expected epoch through count updates = s := by
  simp [commitPage, validSuffix, h]

theorem successful_page_advances_exactly
    (s : DurableCache) (count : Nat) (updates : List Row) :
    (commitPage s s.processed s.mutationEpoch (s.processed + count) count updates).processed =
      s.processed + count := by
  simp [commitPage, validSuffix]

theorem existing_row_update_keeps_ids_and_positions
    (records : List Row) (id value : Nat) :
    (updatePayload records id value).map (fun row => (row.id, row.position)) =
      records.map (fun row => (row.id, row.position)) := by
  induction records with
  | nil => rfl
  | cons row rest ih =>
    simp only [updatePayload, List.map_cons, List.map_map]
    split <;> simp_all [updatePayload]

-- Both terminal output and tool_result are updates of an existing row.
-- Their physical order and identity are invariant even when they arrive
-- in a later batch than the original tool_snapshot.
theorem terminal_and_tool_late_updates_preserve_row_order
    (records : List Row) (toolId resultPayload terminalPayload : Nat) :
    ((updatePayload (updatePayload records toolId resultPayload) toolId terminalPayload).map Row.id) =
      records.map Row.id := by
  rw [late_update_preserves_id, late_update_preserves_id]

end DesktopHistoryPaging
