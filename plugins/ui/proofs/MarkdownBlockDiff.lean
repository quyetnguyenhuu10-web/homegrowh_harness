/-!
# Correctness of row-level Markdown HTML reconciliation

The Markdown parser is an *oracle*: no particular syntax or prefix stability
is assumed. The parser may revise any previous block after more input (for
example lists, checkbox links, reference definitions or incomplete emphasis).

The theorem proves exactly the property we need for an incremental UI:
  - do nothing when the previous rendered HTML equals the new HTML;
  - otherwise apply the new HTML (or remove a block);
  - the resulting view is extensionally equal to the newest parse, for EVERY
    block ID, regardless of whether the parser's interpretation changed.

This is about the diff/patch algorithm, NOT a formalization of markdown-it.
-/

namespace MarkdownBlockDiff

abbrev View := Nat → Option String

/-- `none` means no DOM mutation. `some none` is a remove; `some (some x)`
    inserts/replaces HTML. -/
def changeAt (previous next : View) (id : Nat) : Option (Option String) :=
  if previous id = next id then none else some (next id)

def applyChanges (previous next : View) : View := fun id =>
  match changeAt previous next id with
  | none => previous id
  | some html => html

/-- If a block is unchanged, there is no mutation (hence no DOM replacement). -/
theorem no_mutation_for_identical_html (previous next : View) (id : Nat)
    (h : previous id = next id) : changeAt previous next id = none := by
  simp [changeAt, h]

/-- A changed block generates precisely a mutation containing the new HTML,
    including `none` for a removed row. -/
theorem mutation_for_changed_html (previous next : View) (id : Nat)
    (h : previous id ≠ next id) :
    changeAt previous next id = some (next id) := by
  simp [changeAt, h]

/-- Reconciliation is correct independently of Markdown grammar: after
    applying mutations, the visible HTML agrees with the latest parse. -/
theorem applying_diff_restores_latest (previous next : View) :
    applyChanges previous next = next := by
  funext id
  by_cases h : previous id = next id
  · simp [applyChanges, changeAt, h]
  · simp [applyChanges, changeAt, h]

/-- Streaming correctness for an arbitrary history: after any number of
    preceding snapshots, applying the newest parse reaches EXACTLY its HTML.
    No stability assumption about list, emphasis or checkbox syntax is used. -/
theorem repeated_reconciliation_correct (initial latest : View) (history : List View) :
    (history ++ [latest]).foldl applyChanges initial = latest := by
  simp only [List.foldl_append, List.foldl_cons, List.foldl_nil]
  exact applying_diff_restores_latest _ _

end MarkdownBlockDiff
