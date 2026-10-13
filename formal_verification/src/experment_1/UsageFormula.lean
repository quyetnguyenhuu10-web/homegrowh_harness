import Init

/-!
# Usage formulas are protocol data, not provider-specific code

The interpreter receives an environment of *already extracted* token counts.
Every field name and the expression tree are supplied by data.

The C++ runtime additionally handles JSON parsing, bounded uint64 arithmetic
and malformed documents. This Lean abstraction proves algebraic properties
for valid non-overflowing values; it is NOT a refinement proof of C++.
-/

namespace Experiment1.UsageFormula

abbrev Environment := List (String × Nat)

def lookup : Environment → String → Option Nat
  | [], _ => none
  | (name, value) :: rest, key =>
      if name == key then some value else lookup rest key

inductive Expr where
  | constant (value : Nat)
  | ref (name : String)
  | add (left right : Expr)
  | subtract (left right : Expr)
  | coalesce (preferred fallback : Expr)
  deriving Repr

def eval (environment : Environment) : Expr → Option Nat
  | .constant value => some value
  | .ref name => lookup environment name
  | .add left right => do
      let a ← eval environment left
      let b ← eval environment right
      pure (a + b)
  | .subtract left right => do
      let a ← eval environment left
      let b ← eval environment right
      if b ≤ a then pure (a - b) else none
  | .coalesce preferred fallback =>
      (eval environment preferred).orElse fun _ => eval environment fallback

-- If two provider JSON selectors produce identical canonical fields, every
-- declarative formula produces the same result. No provider identity is used.
theorem formula_independent_of_provider
    (first second : Environment)
    (same : ∀ name, lookup first name = lookup second name)
    (formula : Expr) :
    eval first formula = eval second formula := by
  induction formula with
  | constant value => rfl
  | ref name => exact same name
  | add a b ha hb => simp [eval, ha, hb]
  | subtract a b ha hb => simp [eval, ha, hb]
  | coalesce preferred fallback hp hf => simp [eval, hp, hf]

-- The cache already belongs to input tokens: two declared totals are added
-- once. No cache field is needed to compute a prompt+completion formula.
theorem simple_context (environment : Environment)
    (prompt completion : Nat)
    (hp : lookup environment "prompt" = some prompt)
    (hc : lookup environment "completion" = some completion) :
    eval environment (.add (.ref "prompt") (.ref "completion")) =
      some (prompt + completion) := by
  simp [eval, hp, hc]

-- DeepSeek's equivalent cache breakdown can be expressed as a fallback:
-- cache-hit + cache-miss + completion when available, otherwise
-- prompt + completion, without provider-specific code.
theorem fallback_when_missing (environment : Environment)
    (preferred fallback : Expr)
    (missing : eval environment preferred = none) :
    eval environment (.coalesce preferred fallback) =
      eval environment fallback := by
  simp [eval, missing]

theorem prefer_available (environment : Environment)
    (preferred fallback : Expr) (value : Nat)
    (available : eval environment preferred = some value) :
    eval environment (.coalesce preferred fallback) = some value := by
  simp [eval, available]

theorem zero_is_not_missing (environment : Environment)
    (preferred fallback : Expr)
    (zero : eval environment preferred = some 0) :
    eval environment (.coalesce preferred fallback) = some 0 :=
  prefer_available environment preferred fallback 0 zero

-- A new vendor formula is a registry entry, not a new interpreter branch.
abbrev Registry := List (String × Expr)

def findRule : Registry → String → Option Expr
  | [], _ => none
  | (name, formula) :: rest, key =>
      if name == key then some formula else findRule rest key

def usageFor (registry : Registry) (environment : Environment)
    (vendor : String) : Option Nat :=
  (findRule registry vendor).bind (eval environment)

theorem adding_vendor_preserves_existing
    (registry : Registry) (environment : Environment)
    (newVendor existingVendor : String) (newFormula : Expr)
    (different : newVendor ≠ existingVendor) :
    usageFor ((newVendor, newFormula) :: registry) environment existingVendor =
      usageFor registry environment existingVendor := by
  simp [usageFor, findRule, different]

theorem new_vendor_from_data
    (registry : Registry) (environment : Environment)
    (newVendor : String) (newFormula : Expr) :
    usageFor ((newVendor, newFormula) :: registry) environment newVendor =
      eval environment newFormula := by
  simp [usageFor, findRule]

end Experiment1.UsageFormula
