import Proofs
open Lean
namespace ToolDsl

def field (j : Json) (k : String) : Option Json := (j.getObjVal? k).toOption
def need (j : Json) (k : String) : Except String Json := j.getObjVal? k
def text (j : Json) : Except String String := j.getStr?
def isObj : Json → Bool | .obj _ => true | _ => false
def has (j : Json) (k : String) := (field j k).isSome
def lookupAt (j : Json) (p : Json) : Option Json := do
  let steps ← p.getArr?.toOption
  ToolStatus.getAt j steps.toList
def decimal (j : Json) : Except String String := do
  let n ← match j with
    | .str s => match s.toNat? with
      | some n => if toString n == s then pure n else throw "invalid uint64"
      | none => throw "invalid uint64"
    | _ => j.getNat?
  if n > 18446744073709551615 then throw "uint64 out of range"
  return toString n
def integerValid (value : Json) : Bool :=
  match value.getInt? with | .ok n => n.natAbs ≤ 9007199254740991 | _ => false
def valid (kind : String) (value : Json) (values : Json := .null) : Bool :=
  match kind with
  | "string" => value.getStr?.isOk
  | "nonempty_string" => match value.getStr? with | .ok s => !s.isEmpty | _ => false
  | "boolean" => value.getBool?.isOk
  | "object" => isObj value
  | "object_or_null" => isObj value || value == .null
  | "array" => value.getArr?.isOk
  | "uint64" => (decimal value).isOk
  | "positive_integer" => match value.getNat? with | .ok n => n > 0 && n ≤ 9007199254740991 | _ => false
  | "nonnegative_integer" => match value.getNat? with | .ok n => n ≤ 9007199254740991 | _ => false
  | "integer" => integerValid value
  | "string_or_integer" => value.getStr?.isOk || integerValid value
  | "string_or_string_array" => value.getStr?.isOk || match value.getArr? with
      | .ok a => a.all (fun x => x.getStr?.isOk)
      | _ => false
  | "enum" => match values.getArr? with | .ok a => a.contains value | _ => false
  | "base64" => value.getStr?.isOk
  | _ => false

def stringify : Json → String | .str s => s | other => other.compress
def transform (name : Option Json) (value context : Json) : Except String Json := do
  match name with
  | none => return value
  | some (.str "to_string") => return .str (stringify value)
  | some (.str "ensure_string_array") =>
      match value with
      | .str s => return .arr (if s.isEmpty then #[] else #[.str s])
      | _ => return value
  | some (.str "computer_action_label") => need context "tool_name"
  | some (.str "computer_target_label") =>
      if let some element := field value "element" then
        if isObj element then
          if let some (.str name) := field element "name" then
            if !name.isEmpty then return .str name
          if let some (.str name) := field element "automation_id" then
            if !name.isEmpty then return .str name
          return .str "element"
        return .str s!"element {stringify element}"
      let point := match field value "point" with | some p => if isObj p then p else value | none => value
      match field point "x", field point "y" with
      | some x, some y => return .str s!"{stringify x}, {stringify y}"
      | _, _ => return .str (stringify ((field value "window").getD (.str "")))
  | _ => throw "unknown transform"
def condition (rule context : Json) : Bool :=
  let value := (field rule "from").bind fun source =>
    (source.getStr?.toOption).bind fun key => (field context key).bind fun root =>
      (field rule "path").bind (lookupAt root)
  if let some expected := field rule "equals" then value == some expected
  else value.isSome
def selected (r context : Json) : Except String (Option Json) := do
  if field r "deferred" == some (.bool true) && !(has context "terminal_history") then return none
  let source ← text (← need r "from")
  let root := (field context source).getD .null
  let paths ← match field r "path" with
    | some p => pure #[p]
    | none => (← need r "paths").getArr?
  let kind ← text (← need r "type")
  for p in paths do
    if let some raw := lookupAt root p then
      if raw == .null && field r "nullable" == some (.bool true) then return some .null
      if raw != .null then
        let decoded ← if field r "decode" == some (.str "json_if_string") then
          match raw with | .str s => Json.parse s | _ => pure raw
          else pure raw
        let value ← transform (field r "transform") decoded context
        if valid kind value ((field r "values").getD .null) then return some value
  if let some fallback := field r "default" then
    if (fallback == .null && field r "nullable" == some (.bool true)) || valid kind fallback ((field r "values").getD .null) then return some fallback
    throw "default type mismatch"
  if field r "required" == some (.bool true) then throw "missing required typed field"
  return none

def eval : Nat → Json → Json → Except String (Option Json)
  | 0, _, _ => .error "expression depth"
  | fuel + 1, r, context => do
    if let some predicate := field r "when" then
      if !condition predicate context then return some (← need r "otherwise")
    if let some literal := field r "literal" then return some literal
    if let some fields := field r "object" then
      let entries ← fields.getObj?
      let mut output := []
      for (key, rule) in entries.toList do
        if let some value ← eval fuel rule context then output := output ++ [(key, value)]
      return some (Json.mkObj output)
    if let some choice := field r "choose" then
      let branch := if condition (← need choice "when") context then "then" else "else"
      return ← eval fuel (← need choice branch) context
    if let some arrayRule := field r "array" then
      let some value ← eval fuel arrayRule context | throw "missing array"
      let array ← value.getArr?
      let fields ← context.getObj?
      let itemRule ← need r "item"
      let values ← array.mapM fun item => do
        let itemContext := Json.mkObj (fields.toList.filter (fun p => p.1 != "item") ++ [("item", item)])
        let some value ← eval fuel itemRule itemContext | throw "missing array item"
        pure value
      return some (.arr values)
    selected r context

def depends : Nat → Json → Bool
  | 0, _ => true
  | fuel + 1, .obj fields =>
      let r := Json.obj fields
      (["value", "result", "terminal_history"].any (fun name => field r "from" == some (.str name))) ||
        fields.toList.any (fun p => depends fuel p.2)
  | fuel + 1, .arr values => values.any (depends fuel)
  | _, _ => false

def project (doc : Json) (name : String) (args : Json) (result history : Option Json) : Except String Json := do
  let tool ← need (← need doc "tools") name
  let ownFields : List (String × Json) ← match field tool "fields" with
    | some fields => do pure (← fields.getObj?).toList
    | none => pure []
  let inherited : List (String × Json) ← match field tool "extends" with
    | none => pure []
    | some template => do
      let inherited ← need (← need doc "templates") (← text template)
      pure (← inherited.getObj?).toList
  let combined := inherited.filter (fun p => !(ownFields.any (fun x => x.1 == p.1))) ++ ownFields
  let context := Json.mkObj ([ ("arguments", args), ("value", (result.bind (fun r => field r "value")).getD .null),
    ("result", result.getD .null), ("tool_name", .str name)] ++
    (match history with | some h => [("terminal_history", h)] | none => []))
  let pending := (field doc "pending").getD (Json.mkObj [])
  let mut payload := []
  for (key, rule) in combined do
    let value ← if result.isNone && depends 64 rule then pure (field pending key) else eval 64 rule context
    if let some value := value then payload := payload ++ [(key, value)]
  return Json.mkObj [("renderer", ← need tool "renderer"), ("lifecycle", ← need tool "lifecycle"), ("payload", Json.mkObj payload)]

def successful (value : Json) : Json := Json.mkObj [("success", .bool true), ("value", value), ("error", .null), ("failureMessage", .str "")]
def failedView (error : Json) : Json :=
  let message := match error.getObjValAs? String "message" with | .ok s => s | _ => "Tool failed"
  Json.mkObj [("success", .bool false), ("value", .null), ("error", error), ("failureMessage", .str message)]
def envelopeAt (rule : Json) (key : String) (value : Json) : Except String (Option Json) := do
  return lookupAt value (← need rule key)
def normalizeDecoded : Nat → Array Json → Json → Bool → Except String Json
  | 0, _, _, _ => .error "result depth"
  | fuel + 1, rules, value, allowResultsEnvelope => do
    if value == .null then return successful .null
    for rule in rules do
      let predicate ← need rule "when"
      let selected := match field predicate "path" with | some p => lookupAt value p | none => some value
      let kind ← text (← need predicate "type")
      if selected.any (fun v => valid kind v) then
        let policy ← text (← need rule "policy")
        if !allowResultsEnvelope && policy == "any_failure_else_first_nonnull_object_value" then continue
        if policy == "direct_object_is_success" || policy == "direct_array_is_success" then return successful value
        if policy == "text_as_output" then return successful (Json.mkObj [("output", value)])
        if policy == "value_error_pair" then
          if let some nested ← envelopeAt rule "value" value then
            let error := (← envelopeAt rule "error" value).getD .null
            if error != .null then return failedView error
            return ← normalizeDecoded fuel rules nested false
        else
          let entries ← if policy == "single_record" then pure #[value] else do
            let some entries ← envelopeAt rule "entries" value | throw "missing entries"
            entries.getArr?
          let successPath ← need rule "success"
          if !entries.all (fun e => isObj e && ((lookupAt e successPath).any (fun v => v.getBool?.isOk))) then throw "malformed envelope"
          if let some failed := entries.toList.find? (fun e => lookupAt e successPath == some (.bool false)) then
            return failedView ((← envelopeAt rule "error" failed).getD .null)
          let valuePath ← need rule "value"
          let found := entries.toList.findSome? fun e =>
            (lookupAt e valuePath).bind fun v => if isObj v then some v else none
          let found := found.orElse fun _ =>
            if field rule "allowArrays" == some (.bool true) then
              entries.toList.findSome? fun e => (lookupAt e valuePath).bind fun v => if v.getArr?.isOk then some v else none
            else none
          match found with
          | none => return successful .null
          | some nested => return ← normalizeDecoded fuel rules nested false
    throw "no envelope matched"

def withImage (doc content result : Json) : Except String Json := do
  if field result "success" != some (.bool true) then return result
  let rule ← need (← need doc "events") "result"
  let some image := field rule "image" | return result
  let group ← (← need image "group").getArr?
  let some values := lookupAt content (.arr (group.extract 0 (group.size - 1))) | return result
  let .ok parts := values.getArr? | return result
  let predicate ← need image "when_group"
  let mut images : Array Json := #[]
  for part in parts do
    if lookupAt part (← need predicate "path") == field predicate "equals" then
      match lookupAt part (← need image "path") with
      | none | some .null | some (.str "") => pure ()
      | some (.str src) =>
        images := images.push (Json.mkObj [("src", .str src)])
      | _ => throw "image source must be a string"
  if images.isEmpty then return result
  let fields ← result.getObj?
  let some first := images[0]? | throw "missing image"
  let src ← need first "src"
  return Json.mkObj (fields.toList.filter (fun p => p.1 != "imageSrc" && p.1 != "images")
    ++ [("imageSrc", src), ("images", .arr images)])

def normalize (doc content : Json) : Except String Json := do
  let raw ← ToolStatus.resultText content
  let decoded := match Json.parse raw with | .ok value => value | .error _ => .str raw
  if decoded == .null then throw "decoded result must be an object or text"
  let rules ← (← need (← need (← need doc "events") "result") "envelopes").getArr?
  withImage doc content (← normalizeDecoded 32 rules decoded true)

def ident (rule : Json) (key : String) (event : Json) : Except String Json := do
  let p ← need (← need (← need rule "identity") key) "path"
  match lookupAt event p with | some value => pure value | none => throw "missing identity"
def nonempty (j : Json) : Except String String := do
  let s ← text j
  if s.isEmpty then throw "empty identity"
  return s
def matchesEvent (rule event : Json) : Bool :=
  let m := (field rule "match").getD .null
  field m "source" == field event "source" && field m "type" == field event "type"

def parseEvent (doc event : Json) : Except String Json := do
  let events ← need doc "events"
  let snap ← need events "snapshot"
  if matchesEvent snap event then
    let ready := lookupAt event (← need (← need snap "ready") "path")
    if ready == some (.bool false) then return .null
    if ready != some (.bool true) then throw "invalid ready flag"
    let id ← nonempty (← ident snap "callId" event)
    let name ← nonempty (← ident snap "name" event)
    let some raw := lookupAt event (← need (← need snap "arguments") "path") | throw "missing arguments"
    let args ← ToolStatus.argumentsObject raw
    if has (← need doc "tools") name then
      let _ ← project doc name args none none
    return Json.mkObj [("kind", .str "snapshot"), ("turnId", .str (← decimal (← ident snap "turnId" event))),
      ("toolIndex", .str (← decimal (← ident snap "toolIndex" event))), ("callId", .str id), ("name", .str name),
      ("arguments", args), ("ready", .bool true)]
  let result ← need events "result"
  if matchesEvent result event then
    let id ← nonempty (← ident result "callId" event)
    if id != (← nonempty (← ident result "toolCallId" event)) then throw "unmatched result identity"
    let selectors ← (← need (← need result "content") "selectors").getArr?
    let mut content : Option Json := none
    for selector in selectors do
      if content.isNone then
        match field selector "group" with
        | none => if let some (.str value) := lookupAt event (← need selector "path") then content := some (.str value)
        | some group =>
          let steps ← group.getArr?
          let groupSteps := steps.toList.takeWhile (fun s => s != .str "*")
          if let some (.arr items) := ToolStatus.getAt event groupSteps then
            for item in items do
              if content.isNone then
                let predicate ← need selector "when_group"
                if lookupAt item (← need predicate "path") == field predicate "equals" then
                  if let some (.str value) := lookupAt item (← need selector "path") then content := some (.str value)
    let some resultContent := content | throw "missing result text"
    let turn := ToolStatus.getAt event [.str "data", .str "turn_id"]
    let extra ← match turn with | none => pure [] | some value => pure [("turnId", .str (← decimal value))]
    let normalized ← normalize doc resultContent
    let normalized ← match field result "image" with
      | none => pure normalized
      | some image => withImage doc ((lookupAt event (← need image "content_path")).getD .null) normalized
    return Json.mkObj ([("kind", .str "result"), ("callId", .str id), ("result", normalized)] ++ extra)
  return .null

def command (j : Json) : Except String ToolStatus.NativeCommand := do
  return ⟨← text (← need j "conversationId"), ← text (← need j "terminalId"), ← (← need j "commandId").getNat?⟩
def optCommand (j : Json) : Except String (Option ToolStatus.NativeCommand) := if j == .null then .ok none else some <$> command j
def natString (j : Json) : Except String Nat := do
  let s ← text j
  match s.toNat? with | some n => pure n | none => throw "invalid turn"

def lifecycle (row event : Json) : Except String Json := do
  let identity : ToolStatus.Identity := ⟨← text (← need row "conversationId"),
    ← natString (← need row "turnId"), ← text (← need row "callId")⟩
  let phase ← match ← text (← need row "phase") with
    | "pending" => pure ToolStatus.Phase.pending | "running" => pure .running | "completed" => pure .completed | _ => throw "phase"
  let kind := if field row "kind" == some (.str "ordinary") then ToolStatus.ToolKind.ordinary else .terminalRun
  let delivered ← (← (← need row "delivered").getArr?).toList.mapM command
  let native ← optCommand (← need row "native")
  let r : ToolStatus.Row := ⟨identity, kind, phase, native, delivered⟩
  let k ← text (← need event "kind")
  let e ← if k == "delivered" then pure (ToolStatus.Event.buffersDelivered (← command (← need event "native")))
    else if k == "output" then pure (.terminalOutput (← command (← need event "native"))) else do
      let owner : ToolStatus.Identity := ⟨← text (← need event "conversationId"),
        ← natString (← need event "turnId"), ← text (← need event "callId")⟩
      if k == "snapshot" then pure (.toolSnapshot owner (← (← need event "ready").getBool?) (← (← need event "valid").getBool?))
      else if k == "creation_failed" then pure (.commandCreationFailed owner)
      else pure (.toolResult owner (← optCommand (← need event "native")))
  let next := ToolStatus.step r e
  let nativeJson (n : ToolStatus.NativeCommand) := Json.mkObj [("conversationId", .str n.conversationId), ("terminalId", .str n.terminalId), ("commandId", toJson n.commandId)]
  return Json.mkObj [("conversationId", .str next.identity.conversationId), ("turnId", .str (toString next.identity.turnId)),
    ("callId", .str next.identity.callId), ("kind", (← need row "kind")),
    ("phase", .str (match next.phase with | .pending => "pending" | .running => "running" | .completed => "completed")),
    ("native", next.native.map nativeJson |>.getD .null), ("delivered", .arr (next.delivered.map nativeJson).toArray)]

def runCase (doc c : Json) : Except String Json := do
  match ← text (← need c "op") with
  | "parse" => parseEvent doc (← need c "event")
  | "normalize" => normalize doc (← need c "content")
  | "project" => project doc (← text (← need c "name")) (← need c "arguments") (field c "result") (field c "history")
  | "step" => lifecycle (← need c "row") (← need c "event")
  | _ => throw "unknown reference operation"

def main (args : List String) : IO Unit := do
  let [documentPath, casesPath] := args | throw <| IO.userError "expected document and fixtures paths"
  let .ok doc := Json.parse (← IO.FS.readFile documentPath) | throw <| IO.userError "invalid document"
  let .ok cases := Json.parse (← IO.FS.readFile casesPath) | throw <| IO.userError "invalid cases"
  let .ok items := cases.getArr? | throw <| IO.userError "expected cases array"
  let out := items.map fun c => match runCase doc c with
    | .ok value => Json.mkObj [("ok", .bool true), ("value", value)]
    | .error _ => Json.mkObj [("ok", .bool false)]
  IO.println (Json.arr out).compress
end ToolDsl

def main (args : List String) : IO Unit := ToolDsl.main args
