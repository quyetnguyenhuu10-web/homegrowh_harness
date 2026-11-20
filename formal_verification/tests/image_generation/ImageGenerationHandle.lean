/-! Formal state-machine contract for the provider-neutral image generation handle.
    Provider JSON selectors are integration-tested separately by model_protocol. -/

inductive ImagePhase where
  | absent | running | generating | completed | failed
  deriving DecidableEq, Repr

inductive ImageSignal where
  | started | generating | delivered | rejected
  deriving DecidableEq, Repr

def advance (phase : ImagePhase) (signal : ImageSignal) : ImagePhase :=
  match phase with
  | .completed => .completed
  | .failed => .failed
  | .absent =>
    match signal with
    | .started => .running
    | .generating => .generating
    | .delivered => .completed
    | .rejected => .failed
  | .running =>
    match signal with
    | .started => .running
    | .generating => .generating
    | .delivered => .completed
    | .rejected => .failed
  | .generating =>
    match signal with
    | .started => .generating
    | .generating => .generating
    | .delivered => .completed
    | .rejected => .failed

structure ImageHandle where
  id : String
  phase : ImagePhase

def handleSignal (h : ImageHandle) (signal : ImageSignal) : ImageHandle :=
  { h with phase := advance h.phase signal }

theorem identity_preserved (h : ImageHandle) (s : ImageSignal) :
    (handleSignal h s).id = h.id := by rfl

theorem completed_absorbing (s : ImageSignal) :
    advance .completed s = .completed := by cases s <;> rfl

theorem failed_absorbing (s : ImageSignal) :
    advance .failed s = .failed := by cases s <;> rfl

theorem generating_never_regresses :
    advance .generating .started = .generating := by rfl

theorem begin_before_image :
    advance .absent .started = .running := by rfl

theorem generated_image_finishes :
    advance .generating .delivered = .completed := by rfl

theorem terminal_state_has_no_restart (phase : ImagePhase) (s : ImageSignal) :
    (phase = .completed ∨ phase = .failed) → advance phase s = phase := by
  intro h
  rcases h with h | h
  · subst phase; exact completed_absorbing s
  · subst phase; exact failed_absorbing s
