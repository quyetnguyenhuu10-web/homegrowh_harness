import Lean

/-!
Reference semantics for token.json. There is one generic JSON rule evaluator,
not one evaluator per vendor. This file intentionally imports only Lean.
Theorems concern decoded JSON deltas (not SSE framing, BPE tokenization, or
external provider promises). token.json is checked by the executable main.
-/

namespace TokenDelta
open Lean

abbrev Path := List Json
abbrev Fragments := List Json

def getAt : Json → Path → Option Json
  | value, [] => some value
  | value, (.str name) :: rest =>
      match value.getObjVal? name with
      | .ok child => getAt child rest
      | .error _ => none
  | value, step :: rest =>
      match step.getNat? with
      | .ok index =>
          match value.getArrVal? index with
          | .ok child => getAt child rest
          | .error _ => none
      | .error _ => none

def path (config : Json) (key : String) : Except String Path := do
  return (← config.getObjVal? key |>.bind Json.getArr?).toList

def condition (rule source : Json) : Except String Bool := do
  let selected := getAt source (← path rule "path")
  match rule.getObjVal? "equals" with
  | .ok expected => return selected == some expected
  | .error _ =>
      match rule.getObjVal? "exists" with
      | .ok (.bool true) => return selected.isSome && selected != some .null
      | _ => throw "condition requires equals or exists:true"

def conditions : List Json → Json → Except String Bool
  | [], _ => .ok true
  | current :: rest, value => do
      if !(← condition current value) then return false
      conditions rest value

/- Each '*' visits array elements in order, retaining the first choice index.
   Missing optional fields produce no groups; nonarray '*' rejects the event. -/
def collect (source : Json) : Path → Option Nat → Except String (List (Json × Option Nat))
  | [], index => .ok [(source, index)]
  | step :: rest, index => do
      if step == .str "*" then
        let .arr elements := source | throw "wildcard requires array"
        let nested ← elements.toList.zipIdx.mapM fun (element, position) =>
          collect element rest (index.or (some position))
        return nested.flatten
      else
        let some child := getAt source [step] | return []
        if child == .null then return []
        collect child rest index

def scopeText (payload rule : Json) (index : Option Nat) : Except String String := do
  let selected ←
    match rule.getObjVal? "scope" with
    | .error _ => pure none
    | .ok config =>
        let steps ← config.getArr?
        pure (getAt payload steps.toList)
  match selected with
  | some (.str text) => return text
  | some (.num n) => return toString n
  | some .null | none => return toString (index.getD 0)
  | _ => throw "scope must be text or number"

def extractText (value : Json) (selected : Path) : Except String (Option String) :=
  match getAt value selected with
  | none | some .null | some (.str "") => .ok none
  | some (.str text) => .ok (some text)
  | _ => .error "delta must be text"

def projectSelector (rule event : Json) : Except String Fragments := do
  let marks ←
    match rule.getObjVal? "when" with
    | .ok json => json.getArr?
    | .error _ => pure #[]
  if !(← conditions marks.toList event) then return []
  let groupPath ← path rule "group"
  let textPath ← path rule "value"
  let channel ← (← rule.getObjVal? "channel").getStr?
  let grouped ← collect event groupPath none
  let selected ← grouped.mapM fun (group, index) => do
    match rule.getObjVal? "when_group" with
    | .ok predicate =>
        if !(← condition predicate group) then return none
    | .error _ => pure ()
    match rule.getObjVal? "unless" with
    | .ok predicate =>
        if (← condition predicate group) then return none
    | .error _ => pure ()
    let some text ← extractText group textPath | return none
    let scope ← scopeText event rule index
    return some <| Json.mkObj [
      ("channel", .str channel), ("text", .str text), ("scope", .str scope)]
  return selected.filterMap id

def project (rule event : Json) : Except String Fragments := do
  let selectors ← (← rule.getObjVal? "selectors").getArr?
  let selected ← selectors.toList.mapM (fun selector => projectSelector selector event)
  return selected.flatten

def matchProfile (rule : Json) (vendor endpoint : String) : Bool :=
  (rule.getObjVal? "vendor").toOption == some (.str vendor) &&
  (rule.getObjVal? "endpoint").toOption == some (.str endpoint)

def lookup (vendor endpoint : String) : List Json → Option Json
  | [] => none
  | rule :: rest =>
      if matchProfile rule vendor endpoint then some rule
      else lookup vendor endpoint rest

def decode (document : Json) (vendor endpoint : String)
    (event : Json) : Except String Fragments := do
  let profiles ← (← document.getObjVal? "profiles").getArr?
  let some rule := lookup vendor endpoint profiles.toList
    | throw "unregistered vendor/endpoint"
  project rule event

def stream (document : Json) (vendor endpoint : String) :
    List Json → Except String Fragments
  | [] => .ok []
  | event :: rest => do
      let first ← decode document vendor endpoint event
      let tail ← stream document vendor endpoint rest
      return first ++ tail

-- The reference interpreter does not change the extracted text, including
-- arbitrarily long Unicode fragments. Missing/null text never emits output.
theorem exact_text (event : Json) (selected : Path) (text : String)
    (h : getAt event selected = some (.str text)) (nonempty : text ≠ "") :
    extractText event selected = .ok (some text) := by
  simp [extractText, h]

theorem absent_text (event : Json) (selected : Path)
    (h : getAt event selected = none) :
    extractText event selected = .ok none := by
  simp [extractText, h]

theorem nontext_rejected (event : Json) (selected : Path) (value : Bool)
    (h : getAt event selected = some (.bool value)) :
    extractText event selected = .error "delta must be text" := by
  simp [extractText, h]

-- Once per-event decoding has succeeded, arbitrary batching of normalized
-- fragments cannot change the emitted order or their text.
theorem canonical_batch_append (front back : List Fragments) :
    (front ++ back).flatten = front.flatten ++ back.flatten := by
  simp

-- Adding a different vendor configuration cannot change an existing lookup.
theorem unrelated_profile (vendor endpoint : String) (rule : Json)
    (rest : List Json) (h : matchProfile rule vendor endpoint = false) :
    lookup vendor endpoint (rule :: rest) = lookup vendor endpoint rest := by
  simp [lookup, h]

theorem matching_profile (vendor endpoint : String) (rule : Json)
    (rest : List Json) (h : matchProfile rule vendor endpoint = true) :
    lookup vendor endpoint (rule :: rest) = some rule := by
  simp [lookup, h]

theorem empty_registry (vendor endpoint : String) :
    lookup vendor endpoint [] = none := by
  rfl

private def parseOrThrow (text : String) : IO Json := do
  match Json.parse text with
  | .ok value => return value
  | .error error => throw <| IO.userError error

private def must (actual expected : Except String Fragments) (label : String) : IO Unit := do
  let equal := match actual, expected with
    | .ok left, .ok right => left == right
    | .error left, .error right => left == right
    | _, _ => false
  if !equal then
    throw <| IO.userError s!"token.json failed Lean reference for {label}"

private def fixture (vendor endpoint : String) (event : Json) (channel : String)
    (text : String) (scope : String) (rules : Json) : IO Unit := do
  must (decode rules vendor endpoint event) (.ok [
    Json.mkObj [("channel", .str channel), ("text", .str text), ("scope", .str scope)]
  ]) s!"{vendor}/{endpoint}"

/- This executable reads the PRODUCTION token.json file, not a copied proof
   rule. If a selector is removed or changed, its vendor fixture must pass again.
   These fixtures are not a live vendor API conformity guarantee. -/
def main : IO Unit := do
  let document ← parseOrThrow (← IO.FS.readFile "src/token.json")
  let profiles ← match document.getObjVal? "profiles" with
    | .ok (.arr items) => pure items.toList
    | _ => throw <| IO.userError "missing token profiles"
  let required : List (String × String) := [
    ("openai", "chat_completions"), ("openai", "responses"),
    ("deepseek", "chat_completions"), ("deepseek", "responses"),
    ("nanoGPT", "chat_completions"), ("nanoGPT", "responses"),
    ("mistral", "chat_completions"), ("cohere", "chat_v2"),
    ("anthropic", "messages"), ("gemini", "generate_content")]
  if profiles.length != required.length then
    throw <| IO.userError "profile count changed without Lean proof coverage"
  for (vendor, endpoint) in required do
    if (profiles.filter (fun profile => matchProfile profile vendor endpoint)).length != 1 then
      throw <| IO.userError s!"missing or duplicate Lean profile {vendor}/{endpoint}"

  let chat ← parseOrThrow "{\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}"
  let reason ← parseOrThrow "{\"choices\":[{\"delta\":{\"reasoning_content\":\"Think\"}}]}"
  let response ← parseOrThrow "{\"type\":\"response.output_text.delta\",\"output_index\":2,\"delta\":\"Hello\"}"
  let responseReason ← parseOrThrow "{\"type\":\"response.reasoning_summary_text.delta\",\"output_index\":2,\"delta\":\"Think\"}"
  for vendor in ["openai", "deepseek", "nanoGPT"] do
    fixture vendor "chat_completions" chat "content" "Hello" "0" document
    fixture vendor "chat_completions" reason "reasoning" "Think" "0" document
    fixture vendor "responses" response "content" "Hello" "2" document
    fixture vendor "responses" responseReason "reasoning" "Think" "2" document
  fixture "mistral" "chat_completions" chat "content" "Hello" "0" document
  fixture "cohere" "chat_v2"
    (← parseOrThrow "{\"type\":\"content-delta\",\"delta\":{\"message\":{\"content\":{\"text\":\"Hello\"}}}}")
    "content" "Hello" "0" document
  fixture "cohere" "chat_v2"
    (← parseOrThrow "{\"type\":\"thinking-delta\",\"delta\":{\"message\":{\"thinking\":\"Think\"}}}")
    "reasoning" "Think" "0" document
  fixture "anthropic" "messages"
    (← parseOrThrow "{\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Think\"}}")
    "reasoning" "Think" "1" document
  fixture "anthropic" "messages"
    (← parseOrThrow "{\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}")
    "content" "Hello" "1" document
  fixture "gemini" "generate_content"
    (← parseOrThrow "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello\"}]}}]}")
    "content" "Hello" "0" document
  fixture "gemini" "generate_content"
    (← parseOrThrow "{\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"Think\"}]}}]}")
    "reasoning" "Think" "0" document
  must (decode document "openai" "responses"
    (← parseOrThrow "{\"type\":\"response.function_call_arguments.delta\",\"delta\":\"not text\"}"))
    (.ok []) "tool-only event"
  must (decode document "openai" "chat_completions"
    (← parseOrThrow "{\"choices\":[{\"delta\":{\"content\":null}}]}"))
    (.ok []) "null content"
  if (decode document "openai" "chat_completions"
       (← parseOrThrow "{\"choices\":[{\"delta\":{\"content\":123}}]}")).isOk then
    throw <| IO.userError "non-string token was silently accepted"
  if (decode document "unknown" "responses" response).isOk then
    throw <| IO.userError "unknown vendor must fail closed"
  IO.println "PASS: Lean token DSL checked all 10 profiles and reference invariants"

end TokenDelta

#print axioms TokenDelta.exact_text
#print axioms TokenDelta.absent_text
#print axioms TokenDelta.nontext_rejected
#print axioms TokenDelta.canonical_batch_append
#print axioms TokenDelta.unrelated_profile
#print axioms TokenDelta.matching_profile
#print axioms TokenDelta.empty_registry

def main : IO Unit := TokenDelta.main
