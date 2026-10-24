/-!
# Verified append stability for complete, newline-terminated fenced code blocks

This proves a deliberately narrow, useful claim: a streaming scanner never
changes or removes a previously emitted *closed fence certificate* when more
complete lines arrive. The predicates `openFence` and `closeFence` are abstract:
the HTML/CSS/Markdown grammar is not reimplemented or assumed to be verified
by Lean. The corresponding TypeScript implementation asks markdown-it for the
actual `fence` tokens and checks the closing physical line and top-level scope.

The theorem does NOT claim that the HTML of all earlier Markdown is stable.
Reference definitions, list looseness and unfinished lines make that false.
-/

namespace MarkdownFence

structure Fence where
  marker : Char
  minimumWidth : Nat
  deriving Repr, DecidableEq

/-- A *physical* closing-line candidate, AFTER the markdown-it grammar has
    identified a top-level fenced code block. These are the exact guard fields
    checked by the TypeScript implementation. -/
structure ClosingLine where
  indent : Nat
  marker : Char
  width : Nat
  onlyWhitespaceAfter : Bool
  hasTerminatingLf : Bool
  deriving Repr, DecidableEq

def validClosing (fence : Fence) (line : ClosingLine) : Bool :=
  decide (line.indent ≤ 3 ∧ line.marker = fence.marker
    ∧ fence.minimumWidth ≤ line.width
    ∧ line.onlyWhitespaceAfter = true ∧ line.hasTerminatingLf = true)

/-- A certificate can be closed only with the same marker, a long-enough run,
    at most three leading spaces, no non-whitespace suffix, and a complete LF.
    This is a structural check; it does not claim to implement all Markdown. -/
theorem valid_closing_sound (fence : Fence) (line : ClosingLine)
    (h : validClosing fence line = true) :
    line.indent ≤ 3 ∧ line.marker = fence.marker
      ∧ fence.minimumWidth ≤ line.width
      ∧ line.onlyWhitespaceAfter = true ∧ line.hasTerminatingLf = true := by
  exact of_decide_eq_true h

structure Active where
  startLine : Nat
  fence : Fence
  body : List String
  deriving Repr, DecidableEq

structure Closed where
  startLine : Nat
  afterEndLine : Nat
  body : List String
  deriving Repr, DecidableEq

structure State where
  nextLine : Nat := 0
  active : Option Active := none
  closed : List Closed := []
  deriving Repr, DecidableEq

/-- `openFence` and `closeFence` are supplied by a block grammar. Only
    **complete** physical lines are fed to the scanner. -/
def step (openFence : String → Option Fence)
    (closeFence : Fence → String → Bool) (s : State) (line : String) : State :=
  match s.active with
  | none =>
    match openFence line with
    | none => { s with nextLine := s.nextLine + 1 }
    | some fence =>
      { s with nextLine := s.nextLine + 1
               active := some ⟨s.nextLine, fence, []⟩ }
  | some active =>
    if closeFence active.fence line then
      { s with nextLine := s.nextLine + 1
               active := none
               closed := s.closed ++ [⟨active.startLine, s.nextLine + 1, active.body⟩] }
    else
      { s with nextLine := s.nextLine + 1
               active := some { active with body := active.body ++ [line] } }

def scan (openFence : String → Option Fence)
    (closeFence : Fence → String → Bool) (lines : List String) : State :=
  lines.foldl (step openFence closeFence) {}

def Prefix {α : Type} (xs ys : List α) : Prop := ∃ tail, ys = xs ++ tail

/-- One complete line can only preserve the list of already certified code
    blocks or append a single new closed block. -/
theorem step_preserves_closed (openFence : String → Option Fence)
    (closeFence : Fence → String → Bool) (s : State) (line : String) :
    Prefix s.closed (step openFence closeFence s line).closed := by
  unfold Prefix step
  cases h : s.active with
  | none =>
    cases o : openFence line with
    | none => exact ⟨[], by simp⟩
    | some f => exact ⟨[], by simp⟩
  | some a =>
    by_cases c : closeFence a.fence line
    · exact ⟨[⟨a.startLine, s.nextLine + 1, a.body⟩], by simp [c]⟩
    · exact ⟨[], by simp [c]⟩

/-- Arbitrarily many subsequent complete lines cannot revoke a certificate. -/
theorem fold_preserves_closed (openFence : String → Option Fence)
    (closeFence : Fence → String → Bool) (s : State) (suffix : List String) :
    Prefix s.closed (suffix.foldl (step openFence closeFence) s).closed := by
  induction suffix generalizing s with
  | nil => exact ⟨[], by simp⟩
  | cons line rest ih =>
    obtain ⟨first, hfirst⟩ := step_preserves_closed openFence closeFence s line
    obtain ⟨later, hlater⟩ := ih (step openFence closeFence s line)
    refine ⟨first ++ later, ?_⟩
    simp only [List.foldl_cons, hlater, hfirst, List.append_assoc]

/-- Main theorem: once the scanner emits a complete fenced block, its start,
    end and entire body are a prefix of the certified result after ANY suffix.
    This is the property required to retain a completed code block DOM node. -/
theorem closed_fences_stable_under_append (openFence : String → Option Fence)
    (closeFence : Fence → String → Bool) (prefixLines suffixLines : List String) :
    Prefix (scan openFence closeFence prefixLines).closed
      (scan openFence closeFence (prefixLines ++ suffixLines)).closed := by
  simpa only [scan, List.foldl_append] using
    (fold_preserves_closed openFence closeFence
      (scan openFence closeFence prefixLines) suffixLines)

/-- Exact certified objects, not only their number, are immutable. -/
theorem certified_block_survives (openFence : String → Option Fence)
    (closeFence : Fence → String → Bool) (prefixLines suffixLines : List String)
    (certificate : Closed)
    (h : certificate ∈ (scan openFence closeFence prefixLines).closed) :
    certificate ∈ (scan openFence closeFence (prefixLines ++ suffixLines)).closed := by
  obtain ⟨tail, htail⟩ := closed_fences_stable_under_append
    openFence closeFence prefixLines suffixLines
  rw [htail]
  exact List.mem_append.mpr (Or.inl h)

end MarkdownFence
