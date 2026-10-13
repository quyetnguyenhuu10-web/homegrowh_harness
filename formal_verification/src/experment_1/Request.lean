import Init

/-!
# Experiment 1: request construction is a data interpretation problem

The protocol-specific information is *only* a list of field bindings.
The evaluator never branches on provider, model id, endpoint, or field name.
Failure to resolve any required source is explicit (`none`).

The model intentionally operates on an already-decoded JSON-like value. A
filesystem resolver and an SQLite history adapter are external to this theorem.
-/

namespace Experiment1.Request

inductive Value where
  | text (value : String)
  | array (values : List Value)
  | object (fields : List (String × Value))
  deriving Repr, BEq

abbrev Environment := List (String × Value)

def lookup : Environment → String → Option Value
  | [], _ => none
  | (name, value) :: tail, key =>
      if name == key then some value else lookup tail key

inductive Expr where
  | literal (value : Value)
  | read (source : String)
  | concatArrays (sources : List String)
  deriving Repr

def elements : Value → List Value
  | .array xs => xs
  | value => [value]

def evaluate (env : Environment) : Expr → Option Value
  | .literal value => some value
  | .read key => lookup env key
  | .concatArrays keys =>
      (keys.mapM (lookup env)).map fun values =>
        .array (values.flatMap elements)

abbrev Field := String × Expr

def build : List Field → Environment → Option (List (String × Value))
  | [], _ => some []
  | (name, expr) :: rest, env => do
      let value ← evaluate env expr
      let tail ← build rest env
      pure ((name, value) :: tail)

theorem evaluate_literal (env : Environment) (value : Value) :
    evaluate env (.literal value) = some value := rfl

theorem evaluate_read (env : Environment) (key : String) :
    evaluate env (.read key) = lookup env key := rfl

theorem lookup_head (key : String) (value : Value) (tail : Environment) :
    lookup ((key, value) :: tail) key = some value := by
  simp [lookup]

theorem lookup_other (key other : String) (value : Value)
    (tail : Environment) (h : other ≠ key) :
    lookup ((other, value) :: tail) key = lookup tail key := by
  simp [lookup, h]

theorem build_missing_source (env : Environment)
    (field source : String) (rest : List Field)
    (missing : lookup env source = none) :
    build ((field, .read source) :: rest) env = none := by
  simp [build, evaluate, missing]

-- Crucial: adding a field is an extension of data, not a change to the engine.
theorem build_cons (env : Environment) (field : Field) (rest : List Field) :
    build (field :: rest) env =
      (evaluate env field.2).bind fun value =>
        (build rest env).map fun tail => (field.1, value) :: tail := by
  cases field with
  | mk name expr =>
      cases h : evaluate env expr with
      | none => simp [build, h]
      | some value =>
          cases ht : build rest env with
          | none => simp [build, h, ht]
          | some tail => simp [build, h, ht]

-- A protocol definition can be split into independent, composable sections.
theorem build_append (env : Environment) (left right : List Field) :
    build (left ++ right) env =
      (build left env).bind fun first =>
        (build right env).map fun second => first ++ second := by
  induction left with
  | nil =>
      simp [build]
  | cons head tail ih =>
      cases head with
      | mk name expr =>
          simp only [List.cons_append, build]
          cases h : evaluate env expr with
          | none =>
              simp [h]
          | some value =>
              simp only [h, ih]
              cases htail : build tail env with
              | none => simp [htail]
              | some first =>
                  cases hright : build right env with
                  | none => simp [htail, hright]
                  | some second => simp [htail, hright]

-- Every expression is independent of any other data source when all the
-- explicitly referenced keys have equal values.
def SameSources (left right : Environment) : Prop :=
  ∀ key, lookup left key = lookup right key

theorem evaluate_ext (left right : Environment)
    (h : SameSources left right) (expr : Expr) :
    evaluate left expr = evaluate right expr := by
  cases expr with
  | literal value => rfl
  | read key => exact h key
  | concatArrays keys =>
      have hmap : keys.mapM (lookup left) = keys.mapM (lookup right) := by
        induction keys with
        | nil => rfl
        | cons key rest ih =>
            simp [h key, ih]
      simp [evaluate, hmap]

theorem build_ext (left right : Environment)
    (h : SameSources left right) (fields : List Field) :
    build fields left = build fields right := by
  induction fields with
  | nil => rfl
  | cons head rest ih =>
      cases head with
      | mk name expr =>
          simp [build, evaluate_ext left right h expr, ih]

end Experiment1.Request
