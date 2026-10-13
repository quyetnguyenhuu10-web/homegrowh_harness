import Init

/-!
# A total, provider-independent DSL for building complete request histories

The interpreter has no predefined "model", "messages", "system", or "input"
field. It gets *all* output keys and source paths from the declarative template.
The caller provides external data (including SQLite history already converted
to a JSON-like tree) as one immutable environment.
-/

namespace Experiment1.History

inductive Value where
  | text (value : String)
  | boolean (value : Bool)
  | natural (value : Nat)
  | array (items : List Value)
  | object (fields : List (String × Value))
  | null
  deriving Repr, BEq

abbrev Environment := List (String × Value)

def lookup : Environment → String → Option Value
  | [], _ => none
  | (key, value) :: rest, requested =>
      if key == requested then some value else lookup rest requested

inductive Selector where
  | field (key : String)
  | index (position : Nat)
  deriving Repr, BEq

def select : Value → List Selector → Option Value
  | value, [] => some value
  | .object fields, .field key :: rest =>
      (lookup fields key).bind (fun value => select value rest)
  | .array items, .index position :: rest =>
      (items[position]?).bind (fun value => select value rest)
  | _, _ => none

inductive Template where
  | constant (value : Value)
  | source (key : String)
  | select (template : Template) (path : List Selector)
  | field (name : String) (template : Template)
  | objectMerge (left right : Template)
  | singleton (template : Template)
  | arrayConcat (left right : Template)
  | mapRows (source binding : String) (template : Template)
  | ifEquals (condition : Template) (expected : Value)
      (onEqual onDifferent : Template)
  deriving Repr

-- Every failure is explicit; a map over history fails if any row fails.
def run (env : Environment) : Template → Option Value
  | .constant value => some value
  | .source key => lookup env key
  | .select inner path => (run env inner).bind (fun value => select value path)
  | .field name inner =>
      (run env inner).map (fun value => .object [(name, value)])
  | .objectMerge left right => do
      let .object l ← run env left | none
      let .object r ← run env right | none
      pure (.object (l ++ r))
  | .singleton inner =>
      (run env inner).map (fun value => .array [value])
  | .arrayConcat left right => do
      let .array l ← run env left | none
      let .array r ← run env right | none
      pure (.array (l ++ r))
  | .mapRows source binding template => do
      let .array rows ← lookup env source | none
      let results ← rows.mapM (fun row => run ((binding, row) :: env) template)
      pure (.array results)
  | .ifEquals condition expected onEqual onDifferent => do
      let actual ← run env condition
      if actual == expected then run env onEqual
      else run env onDifferent

-- Arrays preserve order, so the meaning of a concatenated conversation is
-- independent of the protocol-specific name of its destination field.
theorem concatenate_preserves_history_order (env : Environment)
    (left right : Template) (history current : List Value)
    (hleft : run env left = some (.array history))
    (hright : run env right = some (.array current)) :
    run env (.arrayConcat left right) = some (.array (history ++ current)) := by
  simp [run, hleft, hright]

-- Constructing a field delegates *all* semantics to the supplied template.
theorem field_uses_template (env : Environment) (key : String)
    (template : Template) (value : Value)
    (h : run env template = some value) :
    run env (.field key template) = some (.object [(key, value)]) := by
  simp [run, h]

-- If a referenced row does not exist, the template does not silently emit an
-- empty conversation or another request.
theorem missing_history_fails (env : Environment) (key binding : String)
    (template : Template) (missing : lookup env key = none) :
    run env (.mapRows key binding template) = none := by
  simp [run, missing]

-- Declarative branching permits role mappings such as assistant -> model
-- without introducing any provider check in the evaluator.
theorem branch_equal (env : Environment) (condition onEqual onDifferent : Template)
    (expected : Value)
    (h : run env condition = some expected)
    (reflexive : (expected == expected) = true) :
    run env (.ifEquals condition expected onEqual onDifferent) =
      run env onEqual := by
  simp [run, h, reflexive]

theorem branch_different (env : Environment)
    (condition onEqual onDifferent : Template) (expected actual : Value)
    (h : run env condition = some actual)
    (different : (actual == expected) = false) :
    run env (.ifEquals condition expected onEqual onDifferent) =
      run env onDifferent := by
  simp [run, h, different]

-- Missing controlling data cannot be misinterpreted as a false branch.
theorem branch_missing (env : Environment)
    (condition onEqual onDifferent : Template) (expected : Value)
    (h : run env condition = none) :
    run env (.ifEquals condition expected onEqual onDifferent) = none := by
  simp [run, h]

end Experiment1.History
