import experment_1.ToolRuleJson

/-!
JSON-selected tool-result text. Paths, predicates and their order are data.
This is a reference interpreter, not a refinement proof of C++ or a claim
that an arbitrary rule describes the external tool protocol correctly.
-/

namespace Experiment1.ToolResultJson

open Lean
open Experiment1.ToolRuleJson (Path getAt readPath readText)

inductive Predicate where
  | exists (path : Path) (expected : Bool)
  | equals (path : Path) (expected : Json)
  | kind (path : Path) (expected : String)
  | length (path : Path) (expected : Nat)

structure Rule where
  conditions : List Predicate
  text : Path

structure Configuration where
  rules : List Rule
  removeFields : List String

def hasKind (value : Json) (expected : String) : Bool :=
  match value with
  | .null => expected == "null"
  | .bool _ => expected == "boolean"
  | .num _ => expected == "number"
  | .str _ => expected == "string"
  | .arr _ => expected == "array"
  | .obj _ => expected == "object"

-- Lean's compound JSON BEq is partial/opaque to the kernel. Expose its scalar
-- cases so the production null/bool predicates reduce in universal proofs.
-- Compound literals retain Lean's JSON comparison, used by executable cases.
def equalValue (left right : Json) : Bool :=
  match left, right with
  | .null, .null => true
  | .bool a, .bool b => a == b
  | .num a, .num b => a == b
  | .str a, .str b => a == b
  | .arr _, .arr _ | .obj _, .obj _ => left == right
  | _, _ => false

def accepts (input : Json) : Predicate → Bool
  | .exists path expected => (getAt input path).isSome == expected
  | .equals path expected => (getAt input path).any (fun value => equalValue value expected)
  | .kind path expected => (getAt input path).any (fun value => hasKind value expected)
  | .length path expected =>
      match getAt input path with
      | some (.arr values) => values.size == expected
      | _ => false

def matchesRule (rule : Rule) (input : Json) : Bool :=
  rule.conditions.all (accepts input)

def applyRule (rule : Rule) (input : Json) : Except String (Option String) :=
  if matchesRule rule input then
    match readText input rule.text with
    | some text => .ok (some text)
    | none => .error "matched text path must select a string"
  else .ok none

def extract (rules : List Rule) (input : Json) : Except String (Option String) :=
  match rules with
  | [] => .ok none
  | rule :: rest =>
      match applyRule rule input with
      | .error reason => .error reason
      | .ok (some text) => .ok (some text)
      | .ok none => extract rest input

def requireKeys (value : Json) (keys : List String) : Except String Unit := do
  let fields ← value.getObj?
  if fields.size != keys.length || keys.any (fun key => (value.getObjVal? key).toOption.isNone) then
    throw "unexpected or missing rule fields"

def decodePredicate (value : Json) : Except String Predicate := do
  let path ← readPath (← value.getObjVal? "path")
  let fields ← value.getObj?
  if fields.size != 2 then throw "predicate requires a path and one operator"
  match value.getObjVal? "exists" with
  | .ok expected => return .exists path (← expected.getBool?)
  | .error _ =>
    match value.getObjVal? "equals" with
    | .ok expected => return .equals path expected
    | .error _ =>
      match value.getObjVal? "type" with
      | .ok expected =>
        let kind ← expected.getStr?
        if !["null", "boolean", "number", "string", "array", "object"].contains kind then
          throw "unknown JSON type"
        return .kind path kind
      | .error _ => return .length path (← (← value.getObjVal? "length").getNat?)

def decodeRule (value : Json) : Except String Rule := do
  requireKeys value ["when", "text"]
  let conditions ← (← (← value.getObjVal? "when").getArr?).toList.mapM decodePredicate
  let text ← readPath (← value.getObjVal? "text")
  return ⟨conditions, text⟩

def decodeConfiguration (document : Json) : Except String Configuration := do
  requireKeys document ["rules", "remove_fields"]
  let rules ← (← (← document.getObjVal? "rules").getArr?).toList.mapM decodeRule
  let fields ← (← (← document.getObjVal? "remove_fields").getArr?).toList.mapM Json.getStr?
  return ⟨rules, fields⟩

def extractFromJson (document input : Json) : Except String (Option String) := do
  let config ← decodeConfiguration document
  extract config.rules input

-- For ANY rule and payload, successful text is exactly the selected string.
theorem applyRule_sound (rule : Rule) (input : Json) (text : String)
    (ok : applyRule rule input = .ok (some text)) :
    matchesRule rule input = true ∧ readText input rule.text = some text := by
  unfold applyRule at ok
  split at ok
  · rename_i matched
    cases selected : readText input rule.text with
    | none => simp [selected] at ok
    | some value =>
      simp [selected] at ok
      subst value
      exact ⟨matched, rfl⟩
  · simp at ok

theorem matched_missing_text_rejected (rule : Rule) (input : Json)
    (matched : matchesRule rule input = true)
    (missing : readText input rule.text = none) :
    applyRule rule input = .error "matched text path must select a string" := by
  simp [applyRule, matched, missing]

theorem no_match_ignored (rule : Rule) (input : Json)
    (unmatched : matchesRule rule input = false) : applyRule rule input = .ok none := by
  simp [applyRule, unmatched]

-- First-match dispatch cannot produce text outside a configured matching rule.
theorem extract_sound (rules : List Rule) (input : Json) (text : String)
    (ok : extract rules input = .ok (some text)) :
    ∃ rule ∈ rules, matchesRule rule input = true ∧ readText input rule.text = some text := by
  induction rules with
  | nil => simp [extract] at ok
  | cons rule rest ih =>
    cases applied : applyRule rule input with
    | error reason => simp [extract, applied, Except.bind] at ok
    | ok value =>
      cases value with
      | none =>
        have tail : extract rest input = .ok (some text) := by
          simpa [extract, applied, Except.bind] using ok
        obtain ⟨found, member, sound⟩ := ih tail
        exact ⟨found, List.mem_cons_of_mem rule member, sound⟩
      | some selected =>
        have same : selected = text := by
          simpa [extract, applied, Except.bind] using ok
        subst selected
        exact ⟨rule, List.mem_cons_self, applyRule_sound rule input text applied⟩

-- Arbitrary changed names/indices need no new interpreter if the configured
-- observations agree. This holds for ANY two rules and ANY two JSON payloads.
theorem rule_observation_equivalence (left right : Rule) (a b : Json)
    (guards : matchesRule left a = matchesRule right b)
    (texts : readText a left.text = readText b right.text) :
    applyRule left a = applyRule right b := by
  simp only [applyRule, guards, texts]

theorem parsed_config_uses_same_interpreter (document input : Json)
    (config : Configuration) (decoded : decodeConfiguration document = .ok config) :
    extractFromJson document input = extract config.rules input := by
  unfold extractFromJson
  rw [decoded]
  rfl

end Experiment1.ToolResultJson
