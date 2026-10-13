import Lean
import experment_1.ToolProjection

/-!
# One data-driven extractor for completed tool calls

*All* provider-specific knowledge is in a JSON rule, not in this interpreter:
  items       : JSON path locating the list of completed call candidates
  where       : optional exact match that identifies tool-call items
  id          : path to ID, or null (derive from caller-owned scope + item index)
  name        : path to the function name, relative to each item
  arguments   : path to the original function arguments, relative to each item

There is NO tool-definition input. Extracted arguments are not renamed, merged,
defaulted or coerced according to a provider's advertised tool schema.

This module models complete decoded response items. Streaming fragment framing
is a separate concern, already modeled in Wire/BatchFraming/GlobalFraming.
-/

namespace Experiment1.ToolRuleJson

open Lean
open Experiment1.ToolProjection (PathStep)

abbrev Path := List PathStep

inductive Filter where
  | equals (path : Path) (value : Json)
  | exists (path : Path)

structure Rule where
  items : Path
  predicate : Option Filter
  id : Option Path
  name : Path
  arguments : Path

structure Call where
  id : String
  name : String
  arguments : Json
  deriving BEq

def getAt : Json → Path → Option Json
  | value, [] => some value
  | value, .field key :: rest =>
      match value.getObjVal? key with
      | .ok child => getAt child rest
      | .error _ => none
  | value, .index index :: rest =>
      match value.getArrVal? index with
      | .ok child => getAt child rest
      | .error _ => none

def readText (value : Json) (path : Path) : Option String :=
  (getAt value path).bind fun selected =>
    match selected with
    | .str text => some text
    | _ => none

def pathStep : Json → Except String PathStep
  | .str key => .ok (.field key)
  | value =>
      match value.getNat? with
      | .ok number => .ok (.index number)
      | .error _ => .error "path steps must be field names or nonnegative indices"

def readPath (value : Json) : Except String Path := do
  let array ← value.getArr?
  array.toList.mapM pathStep

def requiredPath (document : Json) (key : String) : Except String Path := do
  let value ← document.getObjVal? key
  let path ← readPath value
  if path.isEmpty then
    throw s!"{key} must specify a nonempty path"
  else return path

def decodeRule (document : Json) : Except String Rule := do
  let _ ← document.getObj?
  let items ← requiredPath document "items"
  let name ← requiredPath document "name"
  let arguments ← requiredPath document "arguments"
  let id ← match document.getObjVal? "id" with
    | .ok .null => pure none
    | .ok value => (readPath value).map some
    | .error _ => throw "id must be a path array or null"
  let predicate ← match document.getObjVal? "where" with
    | .ok filter =>
        let path ← requiredPath filter "path"
        match filter.getObjVal? "equals" with
        | .ok expected => pure (some (.equals path expected))
        | .error _ =>
            match filter.getObjVal? "exists" with
            | .ok (.bool true) => pure (some (.exists path))
            | _ => throw "where must contain equals or exists:true"
    | .error _ => pure none
  return ⟨items, predicate, id, name, arguments⟩

def selected (rule : Rule) (item : Json) : Bool :=
  match rule.predicate with
  | none => true
  | some (.equals path expected) => getAt item path == some expected
  | some (.exists path) => (getAt item path).isSome

def resolveId (rule : Rule) (scope : String) (index : Nat)
    (item : Json) : Except String String :=
  match rule.id with
  | some path =>
      match readText item path with
      | some identifier => .ok identifier
      | none => .error "selected tool item has no string id"
  | none =>
      if scope.isEmpty then .error "missing caller-owned scope for synthetic id"
      else .ok (scope ++ "/" ++ toString index)

def project (rule : Rule) (scope : String) (index : Nat) (item : Json) :
    Except String (Option Call) :=
  if !selected rule item then .ok none
  else
    match getAt item rule.arguments with
    | none => .error "selected tool item has no arguments"
    | some args =>
        match readText item rule.name with
        | none => .error "selected tool item has no name"
        | some name =>
            match resolveId rule scope index item with
            | .error reason => .error reason
            | .ok id =>
                if id.isEmpty || name.isEmpty then
                  .error "tool id/name cannot be empty"
                else .ok (some ⟨id, name, args⟩)

def projectAll (rule : Rule) (scope : String) : Nat → List Json →
    Except String (List Call)
  | _, [] => .ok []
  | index, item :: rest => do
      let current ← project rule scope index item
      let tail ← projectAll rule scope (index + 1) rest
      return match current with
        | none => tail
        | some call => call :: tail

def extract (rule : Rule) (scope : String) (response : Json) :
    Except String (List Call) := do
  let some collection := getAt response rule.items
    | throw "configured tool-call collection is missing"
  let .arr items := collection
    | throw "configured tool-call collection is not an array"
  projectAll rule scope 0 items.toList

def extractFromJsonRule (document response : Json) (scope : String) :
    Except String (List Call) :=
  match decodeRule document with
  | .error reason => .error reason
  | .ok rule => extract rule scope response

-- The only shared normalization before calling the existing runtime:
-- accept JSON object/array arguments (Anthropic/Gemini), or parse JSON encoded
-- as a string (OpenAI Chat/Responses). It never inspects tool definitions.
def decodeArguments (value : Json) : Except String Json := do
  let decoded ←
    match value with
    | .str bytes => Json.parse bytes
    | other => pure other
  match decoded with
  | .obj _ | .arr _ => pure decoded
  | _ => throw "tool arguments must be a JSON object or array"

-- The envelope is the canonical shape already understood by tool_runtime:
-- {id, type:function, function:{name, arguments:"<JSON>"}}.
-- Building it does not execute the tool and does not grant permissions.
def runtimePacket (call : Call) : Except String Json :=
  match decodeArguments call.arguments with
  | .error reason => .error reason
  | .ok arguments => .ok <| Json.mkObj [
      ("id", .str call.id),
      ("type", .str "function"),
      ("function", Json.mkObj [
        ("name", .str call.name),
        ("arguments", .str arguments.compress)])]

def runtimePackets (ruleDocument response : Json) (scope : String) :
    Except String (List Json) := do
  let calls ← extractFromJsonRule ruleDocument response scope
  calls.mapM runtimePacket

-- === General theorems ===

-- Any successful extraction preserves the *exact subtree* at the JSON path
-- declared for its arguments. It cannot silently read arguments from a
-- provider-specific hardcoded location or from a tool definition.
theorem project_preserves_arguments (rule : Rule) (scope : String)
    (index : Nat) (item : Json) (call : Call)
    (ok : project rule scope index item = .ok (some call)) :
    getAt item rule.arguments = some call.arguments := by
  unfold project at ok
  by_cases isTool : selected rule item = true
  · simp [isTool] at ok
    cases arg : getAt item rule.arguments with
    | none => simp [arg] at ok
    | some value =>
        cases name : readText item rule.name with
        | none => simp [arg, name] at ok
        | some functionName =>
            cases identity : resolveId rule scope index item with
            | error reason => simp [arg, name, identity] at ok
            | ok identifier =>
                by_cases empty : identifier.isEmpty = true ∨ functionName.isEmpty = true
                · simp [arg, name, identity, empty] at ok
                · simp [arg, name, identity, empty] at ok
                  cases ok
                  rfl
  · simp [isTool] at ok

theorem ignored_non_tool (rule : Rule) (scope : String)
    (index : Nat) (item : Json) (notTool : selected rule item = false) :
    project rule scope index item = .ok none := by
  simp [project, notTool]

theorem missing_tool_arguments_rejected (rule : Rule) (scope : String)
    (index : Nat) (item : Json)
    (tool : selected rule item = true)
    (missing : getAt item rule.arguments = none) :
    project rule scope index item =
      .error "selected tool item has no arguments" := by
  simp [project, tool, missing]

-- Once a JSON config successfully decodes to a rule, the exact same generic
-- interpreter is used: adding another config needs no new dispatch branches.
theorem json_rule_uses_same_interpreter
    (document response : Json) (scope : String) (rule : Rule)
    (decoded : decodeRule document = .ok rule) :
    extractFromJsonRule document response scope = extract rule scope response := by
  simp [extractFromJsonRule, decoded]

def packetName (packet : Json) : Option Json := do
  let function ← (packet.getObjVal? "function").toOption
  (function.getObjVal? "name").toOption

def packetArguments (packet : Json) : Option Json := do
  let function ← (packet.getObjVal? "function").toOption
  (function.getObjVal? "arguments").toOption

-- The runtime receives exactly the function name extracted, independent of
-- the provider's original response structure and tool definition syntax.
theorem runtime_packet_name (call : Call) (packet : Json)
    (ok : runtimePacket call = .ok packet) :
    packetName packet = some (.str call.name) := by
  unfold runtimePacket at ok
  cases parsed : decodeArguments call.arguments with
  | error reason => simp [parsed] at ok
  | ok args =>
      simp [parsed] at ok
      cases ok
      rfl

theorem runtime_packet_id (call : Call) (packet : Json)
    (ok : runtimePacket call = .ok packet) :
    (packet.getObjVal? "id").toOption = some (.str call.id) := by
  unfold runtimePacket at ok
  cases decoded : decodeArguments call.arguments with
  | error reason => simp [decoded] at ok
  | ok args =>
      simp [decoded] at ok
      cases ok
      rfl

-- No parameter renaming, defaulting or provider-dependent argument schema.
-- Runtime receives the JSON bytes of exactly the decoded argument value.
theorem runtime_packet_arguments (call : Call) (packet args : Json)
    (decoded : decodeArguments call.arguments = .ok args)
    (ok : runtimePacket call = .ok packet) :
    packetArguments packet = some (.str args.compress) := by
  simp [runtimePacket, decoded] at ok
  cases ok
  rfl

end Experiment1.ToolRuleJson
