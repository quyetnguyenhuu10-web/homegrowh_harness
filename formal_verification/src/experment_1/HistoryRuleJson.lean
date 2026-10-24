import Lean
import experment_1.ToolRuleJson

/-!
# Declarative history projection from real JSON rules

This model consumes a JSON object with `rules` indexed by canonical message
`role`. Each role contains an ordered array of actions. `emit` is a JSON
expression with one of: `const`, `path`, `optional_path`, `object`,
`map_if_array`.
An action optionally contains `when_present`, `when_absent` or `each`
(JSON paths). A missing optional path never fabricates a field.

No branch in the evaluator identifies a provider. One history row may emit
zero, one or many provider input items. A missing mandatory path is an error.
This is a formal model, not a claim about existing C++ implementations.
-/

namespace Experiment1.HistoryRuleJson

open Lean
open Experiment1.ToolRuleJson (getAt readPath)

def readRequired (value : Json) (key : String) : Except String Json :=
  value.getObjVal? key

def readConfiguredPath (value : Json) : Except String Experiment1.ToolRuleJson.Path :=
  readPath value

def atPath (input path : Json) : Except String (Option Json) := do
  let parsed ← readConfiguredPath path
  return getAt input parsed

def chooseArrayMapping (mapping item : Json) : Except String Json := do
  let cases ← (← readRequired mapping "cases").getArr?
  if cases.isEmpty then throw "array mapping requires nonempty cases"
  let rec choose : List Json → Except String Json
    | [] =>
        match mapping.getObjVal? "otherwise" with
        | .ok expression => return expression
        | .error _ => throw "array item has no matching mapping case"
    | rule :: rest => do
        let condition ← readRequired rule "when"
        let path ← readRequired condition "path"
        let expected ← readRequired condition "equals"
        let actual ← atPath item path
        if actual == some expected then readRequired rule "emit"
        else choose rest
  choose cases.toList

-- Fuel bounds template nesting and prevents unbounded interpreter recursion.
def evalExpr : Nat → Json → Json → Except String (Option Json)
  | 0, _, _ => .error "expression nesting limit reached"
  | fuel + 1, expr, input => do
      match expr.getObjVal? "const" with
      | .ok value => return some value
      | .error _ =>
          match expr.getObjVal? "path" with
          | .ok path =>
              let value ← atPath input path
              match value with
              | some value => return some value
              | none => throw "required history path is missing"
          | .error _ =>
              match expr.getObjVal? "optional_path" with
              | .ok path => atPath input path
              | .error _ =>
                  match expr.getObjVal? "map_if_array" with
                  | .ok mapping =>
                      let sourceExpr ← readRequired mapping "source"
                      let source ← evalExpr fuel sourceExpr input
                      match source with
                      | none => return none
                      | some (.arr values) =>
                          let results ← values.toList.mapM fun item => do
                            let emit ← chooseArrayMapping mapping item
                            let some result ← evalExpr fuel emit item
                              | throw "array mapping cannot omit an item"
                            return result
                          return some (Json.arr results.toArray)
                      | some scalar => return some scalar
                  | .error _ =>
                      let members ← (← readRequired expr "object").getObj?
                      let entries := members.fold (fun acc key value => (key, value) :: acc) []
                      let results ← entries.mapM fun (key, child) => do
                        let result ← evalExpr fuel child input
                        return (key, result)
                      return some <| Json.mkObj <| results.filterMap fun (key, value) =>
                        value.map fun actual => (key, actual)

def emitValue (expr input : Json) : Except String Json := do
  let some value ← evalExpr 32 expr input
    | throw "top-level emission cannot be omitted"
  return value

def execute (action row : Json) : Except String (List Json) := do
  let expr ← readRequired action "emit"
  match action.getObjVal? "when_absent" with
  | .ok path =>
      let value ← atPath row path
      if value.isSome then return []
  | .error _ => pure ()
  match action.getObjVal? "each" with
  | .ok path =>
      let value ← atPath row path
      match value with
      | none => return []
      | some (.arr items) => items.toList.mapM (emitValue expr)
      | some _ => throw "each path must contain an array"
  | .error _ =>
      match action.getObjVal? "when_present" with
      | .ok path =>
          let value ← atPath row path
          if value.isNone then return []
          else return [← emitValue expr row]
      | .error _ => return [← emitValue expr row]

def convertRow (config row : Json) : Except String (List Json) := do
  let role ← (← readRequired row "role").getStr?
  let rules ← readRequired config "rules"
  let actions ← (← readRequired rules role).getArr?
  let groups ← actions.toList.mapM (fun action => execute action row)
  return groups.flatten

def convertHistory (config : Json) : List Json → Except String (List Json)
  | [] => .ok []
  | row :: rest => do
      let first ← convertRow config row
      let tail ← convertHistory config rest
      return first ++ tail

def convertJsonArray (config history : Json) : Except String Json := do
  let values ← history.getArr?
  return Json.arr (← convertHistory config values.toList).toArray

-- General, provider-independent compositionality: the items produced by a
-- successfully decoded row precede those produced by the remaining history.
theorem convertHistory_cons (config row : Json) (rest front tail : List Json)
    (hrow : convertRow config row = .ok front)
    (htail : convertHistory config rest = .ok tail) :
    convertHistory config (row :: rest) = .ok (front ++ tail) := by
  unfold convertHistory
  rw [hrow, htail]
  rfl

-- Omitted mandatory input is never converted to an empty successful result.
theorem missing_role_rejected (config row : Json) (reason : String)
    (h : row.getObjVal? "role" = .error reason) :
    convertRow config row = .error reason := by
  unfold convertRow readRequired
  rw [h]
  rfl

-- JSON is the executable rule document, not a pointer to provider-specific
-- code. Decoding a JSON text to the same value preserves interpreter results.
theorem parsed_spec_same_interpreter (source : String) (config : Json)
    (history : List Json) (parsed : Json.parse source = .ok config) :
    (Json.parse source).bind (fun rule => convertHistory rule history) =
      convertHistory config history := by
  simp [parsed, Except.bind]

end Experiment1.HistoryRuleJson
