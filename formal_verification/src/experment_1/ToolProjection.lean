import Init

/-!
# Project a completed provider-specific call into canonical tool arguments

This model intentionally starts AFTER the framing/assembly phase. It assumes
the input is a complete JSON-like tree. The DSL supplies the three paths.
No provider, endpoint, or response-field name occurs in the interpreter.

Proofs are relative to the supplied paths. They do not claim that a provider
actually sends the fields described by an arbitrary DSL document.
-/

namespace Experiment1.ToolProjection

inductive Value where
  | text (value : String)
  | natural (value : Nat)
  | boolean (value : Bool)
  | array (values : List Value)
  | object (fields : List (String × Value))
  | null
  deriving Repr, BEq

inductive PathStep where
  | field (name : String)
  | index (position : Nat)
  deriving Repr, BEq

abbrev Path := List PathStep

def fieldValue : List (String × Value) → String → Option Value
  | [], _ => none
  | (name, value) :: rest, key =>
      if name == key then some value else fieldValue rest key

def get : Value → Path → Option Value
  | value, [] => some value
  | .object fields, .field key :: path =>
      (fieldValue fields key).bind (fun value => get value path)
  | .array values, .index index :: path =>
      (values[index]?).bind (fun value => get value path)
  | _, _ => none

def getText (value : Value) (path : Path) : Option String :=
  (get value path).bind fun
    | .text text => some text
    | _ => none

def getKey (value : Value) (path : Path) : Option String :=
  (get value path).bind fun
    | .text text => some text
    | .natural number => some (toString number)
    | _ => none

structure Rule where
  idPath : Path
  namePath : Path
  argumentsPath : Path
  deriving Repr

structure Call where
  id : String
  name : String
  arguments : Value
  deriving Repr, BEq

def project (rule : Rule) (completed : Value) : Option Call := do
  let id ← getText completed rule.idPath
  let name ← getText completed rule.namePath
  let arguments ← get completed rule.argumentsPath
  if id.isEmpty || name.isEmpty then none
  else some ⟨id, name, arguments⟩

-- Some protocols (notably Gemini generateContent) have a function name and
-- structured args, but no server-assigned tool-call id. In that case the
-- *caller* must supply a stable, unambiguous identity for the given turn,
-- candidate and part. The projection engine never silently invents one.
inductive Identity where
  | fromPath (path : Path)
  | external (key : String)
  deriving Repr

structure FlexibleRule where
  identity : Identity
  namePath : Path
  argumentsPath : Path
  deriving Repr

def resolveIdentity (rule : Identity) (completed : Value) : Option String :=
  match rule with
  | .fromPath path => getText completed path
  | .external key => if key.isEmpty then none else some key

def projectFlexible (rule : FlexibleRule) (completed : Value) : Option Call := do
  let id ← resolveIdentity rule.identity completed
  let name ← getText completed rule.namePath
  let arguments ← get completed rule.argumentsPath
  if id.isEmpty || name.isEmpty then none
  else some ⟨id, name, arguments⟩

theorem projectFlexible_missing_arguments (rule : FlexibleRule)
    (completed : Value) (missing : get completed rule.argumentsPath = none) :
    projectFlexible rule completed = none := by
  simp [projectFlexible, missing]

theorem external_empty_id_fails (namePath argumentsPath : Path)
    (completed : Value) :
    projectFlexible ⟨.external "", namePath, argumentsPath⟩ completed = none := by
  have empty : resolveIdentity (.external "") completed = none := rfl
  simp [projectFlexible, empty]

-- Backwards-compatible projection is precisely the path-identity case.
theorem project_equiv_flexible (rule : Rule) (completed : Value) :
    projectFlexible ⟨.fromPath rule.idPath, rule.namePath, rule.argumentsPath⟩
      completed = project rule completed := by
  rfl

-- A missing selector is a hard failure; never manufacture a tool argument.
theorem project_missing_arguments (rule : Rule) (completed : Value)
    (missing : get completed rule.argumentsPath = none) :
    project rule completed = none := by
  simp [project, missing]

theorem project_missing_id (rule : Rule) (completed : Value)
    (missing : getText completed rule.idPath = none) :
    project rule completed = none := by
  simp [project, missing]

-- The projected arguments are precisely the subtree named in the DSL.
theorem project_arguments_sound (rule : Rule) (completed : Value)
    (call : Call) (h : project rule completed = some call) :
    get completed rule.argumentsPath = some call.arguments := by
  unfold project at h
  cases hId : getText completed rule.idPath with
  | none => simp [hId] at h
  | some id =>
      cases hName : getText completed rule.namePath with
      | none => simp [hId, hName] at h
      | some name =>
          cases hArgs : get completed rule.argumentsPath with
          | none => simp [hId, hName, hArgs] at h
          | some args =>
              simp [project, hId, hName, hArgs] at h
              rcases h with ⟨_, equality⟩
              cases equality
              rfl

-- Extraction of a direct top-level field depends on the key, not its position.
theorem fieldValue_other_head (key other : String) (value : Value)
    (rest : List (String × Value)) (different : other ≠ key) :
    fieldValue ((other, value) :: rest) key = fieldValue rest key := by
  simp [fieldValue, different]

theorem fieldValue_same_head (key : String) (value : Value)
    (rest : List (String × Value)) :
    fieldValue ((key, value) :: rest) key = some value := by
  simp [fieldValue]

end Experiment1.ToolProjection
