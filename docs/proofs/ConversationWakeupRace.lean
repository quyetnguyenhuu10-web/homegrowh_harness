import Std

/-!
Finite-state abstract model for Direct Exchange simultaneous wakeups.
Model only; not a correctness claim about the current TypeScript/C++ implementation.
Atomic transitions are the proposed ConversationIngress owner contract.
-/

namespace ConversationWakeupRace

inductive Phase where
  | sleeping
  | starting (lease : Nat)
  | running (lease : Nat)
  | stopping (lease : Nat)
  deriving DecidableEq, Repr

structure State where
  phase : Phase
  nextLease : Nat
  admitted : List Nat
  delivered : List Nat
  pending : List Nat
  groupInbox : List Nat
  deriving Repr

def initial : State := ⟨.sleeping, 1, [], [], [], []⟩

def leaseOf : Phase → Option Nat
  | .sleeping => none
  | .starting n => some n
  | .running n => some n
  | .stopping n => some n

-- Atomic, per-target admission. A duplicate request ID does not create
-- another pending message or another native session lease.
def admit (s : State) (id : Nat) : State :=
  if id ∈ s.admitted then s else
  let wake := s.phase == .sleeping
  { s with
    admitted := s.admitted ++ [id]
    pending := s.pending ++ [id]
    phase := if wake then .starting s.nextLease else s.phase
    nextLease := if wake then s.nextLease + 1 else s.nextLease }

def start (s : State) : State :=
  match s.phase with
  | .starting lease => { s with phase := .running lease }
  | _ => s

def beginStop (s : State) : State :=
  match s.phase with
  | .running lease => { s with phase := .stopping lease }
  | _ => s

-- Closing never drops pending input. If pending remains, reserve next
-- lease ATOMICALLY with releasing the old native lease.
def finishStop (s : State) : State :=
  match s.phase with
  | .stopping _ =>
    if s.pending.isEmpty then { s with phase := .sleeping }
    else { s with phase := .starting s.nextLease, nextLease := s.nextLease + 1 }
  | _ => s

-- A failed startup releases ONLY its own reserved lease and atomically
-- retries if Direct backlog remains. A later callback from the old lease
-- must never cancel the new reservation.
def nativeStartupFailed (s : State) (lease : Nat) : State :=
  match s.phase with
  | .starting current =>
    if current == lease then
      if s.pending.isEmpty then { s with phase := .sleeping }
      else { s with phase := .starting s.nextLease, nextLease := s.nextLease + 1 }
    else s
  | _ => s

-- A matching native provider Request inclusion proof is the ONLY way
-- to remove an admitted head item. Non-head / stale / premature proof is ignored.
def includeProof (s : State) (id : Nat) : State :=
  match s.phase, s.pending with
  | .running _, head :: tail =>
    if id == head then
      { s with delivered := s.delivered ++ [id], pending := tail }
    else s
  | _, _ => s

-- These are the ONLY native-facing lifecycle operations. A callback from
-- an older Session lease is inert, even if a new Session has started.
def nativeStart (s : State) (lease : Nat) : State :=
  if leaseOf s.phase = some lease then start s else s

def nativeBeginStop (s : State) (lease : Nat) : State :=
  if leaseOf s.phase = some lease then beginStop s else s

def nativeFinishStop (s : State) (lease : Nat) : State :=
  if leaseOf s.phase = some lease then finishStop s else s

def nativeProof (s : State) (lease id : Nat) : State :=
  if leaseOf s.phase = some lease then includeProof s id else s

-- A group publication only reaches the mailbox; it never reserves a Send.
def groupAppend (s : State) (messageId : Nat) : State :=
  { s with groupInbox := s.groupInbox ++ [messageId] }

def Ordered (s : State) : Prop := s.admitted = s.delivered ++ s.pending
def Unique (s : State) : Prop := s.admitted.Nodup
def Covered (s : State) : Prop := s.phase = .sleeping → s.pending = []

theorem initial_ordered : Ordered initial := by rfl
theorem initial_unique : Unique initial := by simp [Unique, initial]
theorem initial_covered : Covered initial := by simp [Covered, initial]


theorem admit_ordered (s : State) (id : Nat) (h : Ordered s) : Ordered (admit s id) := by
  by_cases present : id ∈ s.admitted
  · simpa [admit, present] using h
  · simpa [admit, present, Ordered, List.append_assoc] using
      congrArg (fun xs : List Nat => xs ++ [id]) h

theorem admit_mem (s : State) (id : Nat) : id ∈ (admit s id).admitted := by
  by_cases present : id ∈ s.admitted
  · simpa [admit, present]
  · simp [admit, present]

theorem admit_idempotent (s : State) (id : Nat) :
    admit (admit s id) id = admit s id := by
  have h := admit_mem s id
  rw [admit, if_pos h]

theorem start_ordered (s : State) (h : Ordered s) : Ordered (start s) := by
  cases hs : s.phase <;> simpa [start, hs, Ordered] using h

theorem beginStop_ordered (s : State) (h : Ordered s) : Ordered (beginStop s) := by
  cases hs : s.phase <;> simpa [beginStop, hs, Ordered] using h

theorem finishStop_ordered (s : State) (h : Ordered s) : Ordered (finishStop s) := by
  cases hs : s.phase with
  | sleeping => simpa [finishStop, hs, Ordered] using h
  | starting lease => simpa [finishStop, hs, Ordered] using h
  | running lease => simpa [finishStop, hs, Ordered] using h
  | stopping lease =>
    cases hp : s.pending with
    | nil => simpa [finishStop, hs, hp, Ordered] using h
    | cons head tail => simpa [finishStop, hs, hp, Ordered] using h

theorem includeProof_ordered (s : State) (id : Nat) (h : Ordered s) :
    Ordered (includeProof s id) := by
  cases hs : s.phase with
  | sleeping => simpa [includeProof, hs, Ordered] using h
  | starting lease => simpa [includeProof, hs, Ordered] using h
  | stopping lease => simpa [includeProof, hs, Ordered] using h
  | running lease =>
    cases hp : s.pending with
    | nil => simpa [includeProof, hs, hp, Ordered] using h
    | cons head tail =>
      by_cases eq : id = head
      · subst id
        have orderedNext : s.admitted = (s.delivered ++ [head]) ++ tail := by
          calc
            s.admitted = s.delivered ++ s.pending := h
            _ = s.delivered ++ (head :: tail) := by rw [hp]
            _ = (s.delivered ++ [head]) ++ tail := by simp [List.append_assoc]
        simpa [includeProof, hs, hp, Ordered] using orderedNext
      · simpa [includeProof, hs, hp, eq, Ordered] using h

private theorem nodup_push (xs : List Nat) (id : Nat)
    (h : xs.Nodup) (absent : id ∉ xs) : (xs ++ [id]).Nodup := by
  rw [List.nodup_append]
  refine ⟨h, by simp, ?_⟩
  intro a ha b hb eq
  simp only [List.mem_singleton] at hb
  have present : id ∈ xs := by simpa [eq.trans hb] using ha
  exact (absent present).elim

theorem admit_unique (s : State) (id : Nat) (h : Unique s) : Unique (admit s id) := by
  by_cases present : id ∈ s.admitted
  · simpa [admit, present] using h
  · simpa [admit, present, Unique] using nodup_push s.admitted id h present

theorem start_unique (s : State) (h : Unique s) : Unique (start s) := by
  cases hp : s.phase <;> simpa [start, hp, Unique] using h

theorem beginStop_unique (s : State) (h : Unique s) : Unique (beginStop s) := by
  cases hp : s.phase <;> simpa [beginStop, hp, Unique] using h

theorem finishStop_unique (s : State) (h : Unique s) : Unique (finishStop s) := by
  cases hp : s.phase with
  | sleeping => simpa [finishStop, hp, Unique] using h
  | starting lease => simpa [finishStop, hp, Unique] using h
  | running lease => simpa [finishStop, hp, Unique] using h
  | stopping lease =>
    cases pending : s.pending with
    | nil => simpa [finishStop, hp, pending, Unique] using h
    | cons head tail => simpa [finishStop, hp, pending, Unique] using h

theorem includeProof_unique (s : State) (id : Nat) (h : Unique s) :
    Unique (includeProof s id) := by
  cases hp : s.phase with
  | sleeping => simpa [includeProof, hp, Unique] using h
  | starting lease => simpa [includeProof, hp, Unique] using h
  | stopping lease => simpa [includeProof, hp, Unique] using h
  | running lease =>
    cases pending : s.pending with
    | nil => simpa [includeProof, hp, pending, Unique] using h
    | cons head tail =>
      by_cases eq : id = head
      · simpa [includeProof, hp, pending, eq, Unique] using h
      · simpa [includeProof, hp, pending, eq, Unique] using h

theorem groupAppend_ordered (s : State) (msg : Nat) (h : Ordered s) :
    Ordered (groupAppend s msg) := h

theorem groupAppend_unique (s : State) (msg : Nat) (h : Unique s) :
    Unique (groupAppend s msg) := h

theorem group_never_wakes (s : State) (msg : Nat) :
    (groupAppend s msg).phase = s.phase ∧
    (groupAppend s msg).pending = s.pending := by
  simp [groupAppend]

theorem admit_covered (s : State) (id : Nat) (h : Covered s) :
    Covered (admit s id) := by
  by_cases present : id ∈ s.admitted
  · simpa [admit, present] using h
  · cases hp : s.phase <;> simp [Covered, admit, present, hp]

theorem start_covered (s : State) (h : Covered s) : Covered (start s) := by
  cases hp : s.phase <;> simpa [start, hp, Covered] using h

theorem beginStop_covered (s : State) (h : Covered s) : Covered (beginStop s) := by
  cases hp : s.phase <;> simpa [beginStop, hp, Covered] using h

theorem finishStop_covered (s : State) (h : Covered s) : Covered (finishStop s) := by
  cases hp : s.phase with
  | sleeping => simpa [finishStop, hp, Covered] using h
  | starting lease => simpa [finishStop, hp, Covered] using h
  | running lease => simpa [finishStop, hp, Covered] using h
  | stopping lease =>
    cases pending : s.pending with
    | nil => simp [finishStop, hp, pending, Covered]
    | cons head tail => simp [finishStop, hp, pending, Covered]

theorem includeProof_covered (s : State) (id : Nat) (h : Covered s) :
    Covered (includeProof s id) := by
  cases hp : s.phase with
  | sleeping => simpa [includeProof, hp, Covered] using h
  | starting lease => simpa [includeProof, hp, Covered] using h
  | stopping lease => simpa [includeProof, hp, Covered] using h
  | running lease =>
    cases pending : s.pending with
    | nil => simp [includeProof, hp, pending, Covered]
    | cons head tail =>
      by_cases eq : id = head <;> simp [includeProof, hp, pending, eq, Covered]

theorem stale_start_is_inert (s : State) (lease : Nat)
    (stale : leaseOf s.phase ≠ some lease) : nativeStart s lease = s := by
  simp [nativeStart, stale]

theorem stale_stop_is_inert (s : State) (lease : Nat)
    (stale : leaseOf s.phase ≠ some lease) : nativeFinishStop s lease = s := by
  simp [nativeFinishStop, stale]

theorem stale_proof_is_inert (s : State) (lease id : Nat)
    (stale : leaseOf s.phase ≠ some lease) : nativeProof s lease id = s := by
  simp [nativeProof, stale]

theorem startup_failed_ordered (s : State) (lease : Nat) (h : Ordered s) :
    Ordered (nativeStartupFailed s lease) := by
  cases hp : s.phase with
  | sleeping => simpa [nativeStartupFailed, hp] using h
  | running n => simpa [nativeStartupFailed, hp] using h
  | stopping n => simpa [nativeStartupFailed, hp] using h
  | starting current =>
    by_cases eq : current = lease
    · cases pending : s.pending with
      | nil => simpa [nativeStartupFailed, hp, eq, pending, Ordered] using h
      | cons head tail => simpa [nativeStartupFailed, hp, eq, pending, Ordered] using h
    · simpa [nativeStartupFailed, hp, eq] using h

theorem startup_failed_unique (s : State) (lease : Nat) (h : Unique s) :
    Unique (nativeStartupFailed s lease) := by
  cases hp : s.phase with
  | sleeping => simpa [nativeStartupFailed, hp] using h
  | running n => simpa [nativeStartupFailed, hp] using h
  | stopping n => simpa [nativeStartupFailed, hp] using h
  | starting current =>
    by_cases eq : current = lease
    · cases pending : s.pending with
      | nil => simpa [nativeStartupFailed, hp, eq, pending, Unique] using h
      | cons head tail => simpa [nativeStartupFailed, hp, eq, pending, Unique] using h
    · simpa [nativeStartupFailed, hp, eq] using h

theorem startup_failed_covered (s : State) (lease : Nat) (h : Covered s) :
    Covered (nativeStartupFailed s lease) := by
  cases hp : s.phase with
  | sleeping => simpa [nativeStartupFailed, hp] using h
  | running n => simpa [nativeStartupFailed, hp] using h
  | stopping n => simpa [nativeStartupFailed, hp] using h
  | starting current =>
    by_cases eq : current = lease
    · cases pending : s.pending with
      | nil => simp [nativeStartupFailed, hp, eq, pending, Covered]
      | cons head tail => simp [nativeStartupFailed, hp, eq, pending, Covered]
    · simpa [nativeStartupFailed, hp, eq] using h

theorem failed_start_with_work_rearms (s : State) (lease : Nat)
    (starting : s.phase = .starting lease) (nonempty : s.pending ≠ []) :
    (nativeStartupFailed s lease).phase = .starting s.nextLease ∧
    (nativeStartupFailed s lease).nextLease = s.nextLease + 1 ∧
    (nativeStartupFailed s lease).pending = s.pending := by
  cases hp : s.pending with
  | nil => exact False.elim (nonempty hp)
  | cons head tail => simp [nativeStartupFailed, starting, hp]

inductive Action where
  | receive (requestId : Nat)
  | nativeStarted (lease : Nat)
  | nativeStopping (lease : Nat)
  | nativeClosed (lease : Nat)
  | nativeStartFailed (lease : Nat)
  | nativeInclusionProof (lease requestId : Nat)
  | groupMessage (messageId : Nat)
  deriving Repr

def step (s : State) : Action → State
  | .receive id => admit s id
  | .nativeStarted lease => nativeStart s lease
  | .nativeStopping lease => nativeBeginStop s lease
  | .nativeClosed lease => nativeFinishStop s lease
  | .nativeStartFailed lease => nativeStartupFailed s lease
  | .nativeInclusionProof lease id => nativeProof s lease id
  | .groupMessage id => groupAppend s id

def execute (s : State) : List Action → State
  | [] => s
  | action :: rest => execute (step s action) rest

theorem step_ordered (s : State) (a : Action) (h : Ordered s) : Ordered (step s a) := by
  cases a with
  | receive id => exact admit_ordered s id h
  | nativeStarted lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeStart, ok] using start_ordered s h
    · simpa [step, nativeStart, ok] using h
  | nativeStopping lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeBeginStop, ok] using beginStop_ordered s h
    · simpa [step, nativeBeginStop, ok] using h
  | nativeClosed lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeFinishStop, ok] using finishStop_ordered s h
    · simpa [step, nativeFinishStop, ok] using h
  | nativeStartFailed lease => exact startup_failed_ordered s lease h
  | nativeInclusionProof lease id =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeProof, ok] using includeProof_ordered s id h
    · simpa [step, nativeProof, ok] using h
  | groupMessage id => exact groupAppend_ordered s id h

theorem step_unique (s : State) (a : Action) (h : Unique s) : Unique (step s a) := by
  cases a with
  | receive id => exact admit_unique s id h
  | nativeStarted lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeStart, ok] using start_unique s h
    · simpa [step, nativeStart, ok] using h
  | nativeStopping lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeBeginStop, ok] using beginStop_unique s h
    · simpa [step, nativeBeginStop, ok] using h
  | nativeClosed lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeFinishStop, ok] using finishStop_unique s h
    · simpa [step, nativeFinishStop, ok] using h
  | nativeStartFailed lease => exact startup_failed_unique s lease h
  | nativeInclusionProof lease id =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeProof, ok] using includeProof_unique s id h
    · simpa [step, nativeProof, ok] using h
  | groupMessage id => exact groupAppend_unique s id h

theorem step_covered (s : State) (a : Action) (h : Covered s) : Covered (step s a) := by
  cases a with
  | receive id => exact admit_covered s id h
  | nativeStarted lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeStart, ok] using start_covered s h
    · simpa [step, nativeStart, ok] using h
  | nativeStopping lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeBeginStop, ok] using beginStop_covered s h
    · simpa [step, nativeBeginStop, ok] using h
  | nativeClosed lease =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeFinishStop, ok] using finishStop_covered s h
    · simpa [step, nativeFinishStop, ok] using h
  | nativeStartFailed lease => exact startup_failed_covered s lease h
  | nativeInclusionProof lease id =>
    by_cases ok : leaseOf s.phase = some lease
    · simpa [step, nativeProof, ok] using includeProof_covered s id h
    · simpa [step, nativeProof, ok] using h
  | groupMessage id => exact h

-- Arbitrarily long SERIALIZED interleavings preserve every accepted ID,
-- the FIFO prefix relation and no-duplicate admission.
theorem all_traces_ordered (events : List Action) : Ordered (execute initial events) := by
  have aux (s : State) (xs : List Action) (h : Ordered s) :
      Ordered (execute s xs) := by
    induction xs generalizing s with
    | nil => exact h
    | cons act rest ih => exact ih (step s act) (step_ordered s act h)
  exact aux initial events initial_ordered

theorem all_traces_unique (events : List Action) : Unique (execute initial events) := by
  have aux (s : State) (xs : List Action) (h : Unique s) :
      Unique (execute s xs) := by
    induction xs generalizing s with
    | nil => exact h
    | cons act rest ih => exact ih (step s act) (step_unique s act h)
  exact aux initial events initial_unique

-- No reached state can be asleep while a Direct request remains pending.
theorem all_traces_no_stranded_wakeup (events : List Action) :
    Covered (execute initial events) := by
  have aux (s : State) (xs : List Action) (h : Covered s) :
      Covered (execute s xs) := by
    induction xs generalizing s with
    | nil => exact h
    | cons act rest ih => exact ih (step s act) (step_covered s act h)
  exact aux initial events initial_covered

-- For two simultaneous distinct senders, the atomic backend decides either
-- arrival order. In BOTH cases it reserves exactly ONE initial lease.
theorem two_simultaneous_wakeups (a b : Nat) (different : a ≠ b) :
    let ab := admit (admit initial a) b
    let ba := admit (admit initial b) a
    ab.admitted = [a, b] ∧ ab.pending = [a, b] ∧
    ba.admitted = [b, a] ∧ ba.pending = [b, a] ∧
    ab.phase = .starting 1 ∧ ba.phase = .starting 1 ∧
    ab.nextLease = 2 ∧ ba.nextLease = 2 := by
  simp [admit, initial, different, Ne.symm different]

-- An ID that is not the native FIFO head can never be applied early.
theorem cannot_prove_non_head (s : State) (lease head id : Nat) (tail : List Nat)
    (running : s.phase = .running lease) (queue : s.pending = head :: tail)
    (wrong : id ≠ head) : includeProof s id = s := by
  simp [includeProof, running, queue, wrong]

-- If native closes while requests remain, the same atomic owner transition
-- preserves the full queue and reserves a NEW lease (never sleeps with work).
theorem close_with_work_rearms (s : State) (lease : Nat)
    (closing : s.phase = .stopping lease) (nonempty : s.pending ≠ []) :
    (finishStop s).phase = .starting s.nextLease ∧
    (finishStop s).nextLease = s.nextLease + 1 ∧
    (finishStop s).pending = s.pending := by
  cases hp : s.pending with
  | nil => exact False.elim (nonempty hp)
  | cons head tail => simp [finishStop, closing, hp]

-- Any native proof consumes exactly the FIFO head while preserving all
-- later pending requests and every admitted request in the record.
theorem prove_head (s : State) (lease head : Nat) (tail : List Nat)
    (running : s.phase = .running lease) (queue : s.pending = head :: tail) :
    (includeProof s head).delivered = s.delivered ++ [head] ∧
    (includeProof s head).pending = tail ∧
    (includeProof s head).admitted = s.admitted := by
  simp [includeProof, running, queue]

#print axioms all_traces_ordered
#print axioms all_traces_unique
#print axioms all_traces_no_stranded_wakeup
#print axioms two_simultaneous_wakeups
#print axioms stale_proof_is_inert

end ConversationWakeupRace
