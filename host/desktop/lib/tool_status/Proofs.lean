import Lean

/-!
# Tool event projection — Lean 4 reference semantics

This interpreter consumes Session V2's *canonical* EventPort events, not raw
provider SSE. The existing provider adapter is responsible for canonicalizing
OpenAI/DeepSeek/Responses before this boundary. Selectors are data, not code.

Theorems are about this interpreter and its typed events. An external TypeScript
implementation must be checked against the reference; this file alone does not
prove the reliability of a Message Hub or a database.
-/

namespace ToolStatus
open Lean

abbrev Path := List Json

def getAt : Json → Path → Option Json
  | value, [] => some value
  | value, .str key :: rest =>
      match value.getObjVal? key with
      | .ok child => getAt child rest
      | .error _ => none
  | value, index :: rest =>
      match index.getNat? with
      | .ok i =>
          match value.getArrVal? i with
          | .ok child => getAt child rest
          | .error _ => none
      | .error _ => none

inductive ValueType where
  | text | nonemptyText | natural | positive | boolean | object | objectOrNull | array
  deriving Repr, BEq, DecidableEq

def matchesType : ValueType → Json → Bool
  | .text, .str _ => true
  | .nonemptyText, .str s => !s.isEmpty
  | .natural, value => value.getNat?.isOk
  | .positive, value =>
      match value.getNat? with
      | .ok n => n > 0
      | .error _ => false
  | .boolean, .bool _ => true
  | .object, .obj _ => true
  | .objectOrNull, .obj _ => true
  | .objectOrNull, .null => true
  | .array, .arr _ => true
  | _, _ => false

structure Selector where
  paths : List Path
  kind : ValueType
  defaultValue : Option Json := none
  required : Bool := false

def firstValid (source : Json) (kind : ValueType) : List Path → Option Json
  | [] => none
  | path :: rest =>
      match getAt source path with
      | some value =>
          if matchesType kind value then some value else firstValid source kind rest
      | none => firstValid source kind rest

def read (spec : Selector) (source : Json) : Except String (Option Json) :=
  match firstValid source spec.kind spec.paths with
  | some value => .ok (some value)
  | none =>
      match spec.defaultValue with
      | some value =>
          if matchesType spec.kind value then .ok (some value)
          else .error "selector default has the wrong type"
      | none =>
          if spec.required then .error "missing required typed field"
          else .ok none

theorem firstValid_head (source : Json) (kind : ValueType)
    (path : Path) (rest : List Path) (value : Json)
    (hGet : getAt source path = some value)
    (hType : matchesType kind value = true) :
    firstValid source kind (path :: rest) = some value := by
  simp [firstValid, hGet, hType]

theorem read_preserves_selected (spec : Selector) (source value : Json)
    (h : firstValid source spec.kind spec.paths = some value) :
    read spec source = .ok (some value) := by
  simp [read, h]

theorem firstValid_typed (source : Json) (kind : ValueType) (paths : List Path) (value : Json)
    (h : firstValid source kind paths = some value) : matchesType kind value = true := by
  induction paths with
  | nil => simp [firstValid] at h
  | cons path rest ih =>
      cases found : getAt source path with
      | none => exact ih (by simpa [firstValid, found] using h)
      | some candidate =>
          by_cases typed : matchesType kind candidate = true
          · simp [firstValid, found, typed] at h
            cases h
            exact typed
          · exact ih (by simpa [firstValid, found, typed] using h)

theorem required_missing_is_error (spec : Selector) (source : Json)
    (hMissing : firstValid source spec.kind spec.paths = none)
    (hDefault : spec.defaultValue = none)
    (hRequired : spec.required = true) :
    read spec source = .error "missing required typed field" := by
  simp [read, hMissing, hDefault, hRequired]

-- Provider neutrality is conditional on the canonical EventPort input.
-- A provider-specific wire adapter must prove/test its own normalization.
theorem canonical_provider_independent (spec : Selector) (left right : Json)
    (hCanonical : left = right) :
    read spec left = read spec right := by
  rw [hCanonical]

def readPath (value : Json) : Except String Path := do
  let steps ← value.getArr?
  steps.toList.mapM fun step => do
    match step with
    | .str name =>
        if name.isEmpty then throw "empty path component"
        return step
    | other =>
        match other.getNat? with
        | .ok _ => return other
        | .error _ => throw "path components must be strings or natural indices"

def require (doc : Json) (key : String) : Except String Json :=
  doc.getObjVal? key

def typeFromName (name : String) : Except String ValueType :=
  match name with
  | "string" => .ok .text
  | "nonempty_string" => .ok .nonemptyText
  | "nonnegative_integer" => .ok .natural
  | "positive_integer" => .ok .positive
  | "boolean" => .ok .boolean
  | "object" => .ok .object
  | "object_or_null" => .ok .objectOrNull
  | "array" => .ok .array
  | _ => .error s!"Unknown selector type: {name}"

def decodeSelector (rule : Json) : Except String (String × Selector) := do
  let source ← (← require rule "from").getStr?
  if !(["arguments", "value", "result", "terminal_history"].contains source) then
    throw "Unknown selector source"
  let kind ← typeFromName (← (← require rule "type").getStr?)
  let paths ←
    match rule.getObjVal? "path", rule.getObjVal? "paths" with
    | .ok raw, .error _ => do
        let selected ← readPath raw
        pure [selected]
    | .error _, .ok raw => do
        let items ← raw.getArr?
        if items.isEmpty then throw "selector needs a nonempty list of paths"
        items.toList.mapM readPath
    | _, _ => throw "specify exactly one of path or paths"
  let required ← match rule.getObjVal? "required" with
    | .error _ => pure false
    | .ok (.bool value) => pure value
    | _ => throw "required must be boolean"
  let defaultValue := (rule.getObjVal? "default").toOption
  if let some value := defaultValue then
    if !matchesType kind value then throw "default violates declared field type"
  return (source, ⟨paths, kind, defaultValue, required⟩)

def projectField (rule context : Json) : Except String (Option Json) := do
  let (sourceName, spec) ← decodeSelector rule
  let source ← require context sourceName
  read spec source

def projectTool (document : Json) (name : String) (context : Json) :
    Except String Json := do
  let tools ← require document "tools"
  let definition ← require tools name
  let fields ← (← require definition "fields").getObj?
  let mut projected : List (String × Json) := []
  for (key, rule) in fields.toList do
    if let some value ← projectField rule context then
      projected := projected ++ [(key, value)]
  return Json.mkObj projected

-- Field selection uses one evaluator irrespective of vendor and tool name.
theorem projection_same_canonical_rule (rule : Json) (left right : Json)
    (h : left = right) :
    projectField rule left = projectField rule right := by
  rw [h]

def asNonempty (value : Json) : Option String :=
  match value with
  | .str s => if s.isEmpty then none else some s
  | _ => none

def argumentsObject (value : Json) : Except String Json := do
  let parsed ← match value with
    | .str raw => Json.parse raw
    | other => pure other
  match parsed with
  | .obj _ => pure parsed
  | _ => .error "tool arguments must be an object"

structure SnapshotRule where
  source : String
  eventType : String
  callId : Path
  name : Path
  arguments : Path
  ready : Path

structure Snapshot where
  callId : String
  name : String
  arguments : Json
  ready : Bool
  deriving BEq

def matchesEvent (source eventType : String) (event : Json) : Bool :=
  getAt event [.str "source"] == some (.str source) &&
  getAt event [.str "type"] == some (.str eventType)

def snapshot (rule : SnapshotRule) (event : Json) : Option Snapshot :=
  if matchesEvent rule.source rule.eventType event then do
    let id ← (getAt event rule.callId).bind asNonempty
    let name ← (getAt event rule.name).bind asNonempty
    let raw ← getAt event rule.arguments
    let args ← (argumentsObject raw).toOption
    let .bool ready ← getAt event rule.ready | none
    return ⟨id, name, args, ready⟩
  else none

-- A successful snapshot always preserves the canonical call identity.
theorem snapshot_id_sound (rule : SnapshotRule) (event : Json)
    (value : Snapshot) (h : snapshot rule event = some value) :
    (getAt event rule.callId).bind asNonempty = some value.callId := by
  by_cases accepted : matchesEvent rule.source rule.eventType event = true
  · simp only [snapshot, accepted, ↓reduceIte] at h
    cases hId : (getAt event rule.callId).bind asNonempty with
    | none => simp [hId] at h
    | some id =>
        simp [hId] at h
        cases hName : (getAt event rule.name).bind asNonempty with
        | none => simp [hName] at h
        | some name =>
            simp [hName] at h
            cases hArgs : getAt event rule.arguments with
            | none => simp [hArgs] at h
            | some raw =>
                simp [hArgs] at h
                cases hParsed : argumentsObject raw with
                | error reason => simp [hParsed, Except.toOption] at h
                | ok args =>
                    simp [hParsed] at h
                    cases hReady : getAt event rule.ready with
                    | none => simp [hReady] at h
                    | some ready =>
                        cases ready <;> simp [hReady] at h
                        all_goals cases h; rfl
  · simp [snapshot, accepted] at h

structure ResultRule where
  source : String
  eventType : String
  callId : Path
  echoedCallId : Path

structure ResultIdentity where
  callId : String
  deriving BEq

def resultIdentity (rule : ResultRule) (event : Json) : Option ResultIdentity :=
  if matchesEvent rule.source rule.eventType event then do
    let id ← (getAt event rule.callId).bind asNonempty
    let echoed ← (getAt event rule.echoedCallId).bind asNonempty
    if id = echoed then some ⟨id⟩ else none
  else none

theorem result_correlates_exactly (rule : ResultRule) (event : Json)
    (id : ResultIdentity) (h : resultIdentity rule event = some id) :
    (getAt event rule.callId).bind asNonempty =
      (getAt event rule.echoedCallId).bind asNonempty := by
  by_cases accepted : matchesEvent rule.source rule.eventType event = true
  · simp only [resultIdentity, accepted, ↓reduceIte] at h
    cases hi : (getAt event rule.callId).bind asNonempty with
    | none => simp [hi] at h
    | some identifier =>
        cases he : (getAt event rule.echoedCallId).bind asNonempty with
        | none => simp [hi, he] at h
        | some echoed =>
            by_cases equal : identifier = echoed
            · simp [equal]
            · simp [hi, he, equal] at h
  · simp [resultIdentity, accepted] at h

structure ResultView where
  success : Bool
  value : Json
  error : Json
  deriving BEq

def firstText : List Json → Option String
  | [] => none
  | head :: rest =>
      match head.getObjValAs? String "type",
        head.getObjValAs? String "text" with
      | .ok "input_text", .ok text => some text
      | _, _ => firstText rest

def resultText (content : Json) : Except String String :=
  match content with
  | .str text => .ok text
  | .arr parts =>
      match firstText parts.toList with
      | some text => .ok text
      | none => .error "result contains no input_text"
  | _ => .error "tool result content must be text or input_text array"

def parseResultContent (content : Json) : Except String Json := do
  let text ← resultText content
  match Json.parse text with
  | .ok value => .ok value
  | .error _ => .ok (Json.mkObj [("output", .str text)])

def isFailure (value : Json) : Bool :=
  match value.getObjVal? "ok" with
  | .ok (.bool false) => true
  | _ => false

def firstFailure : List Json → Option Json
  | [] => none
  | head :: rest => if isFailure head then some head else firstFailure rest

def firstObjectValue : List Json → Option Json
  | [] => none
  | head :: rest =>
      match head.getObjVal? "value" with
      | .ok (.obj fields) => some (.obj fields)
      | _ => firstObjectValue rest

def errorValue (record : Json) : Json :=
  (record.getObjVal? "error").toOption.getD .null

def unwrapResult (content : Json) : Except String ResultView := do
  let decoded ← parseResultContent content
  match decoded.getObjVal? "results" with
  | .ok (.arr entries) =>
      match firstFailure entries.toList with
      | some failed => .ok ⟨false, .null, errorValue failed⟩
      | none => .ok ⟨true, (firstObjectValue entries.toList).getD decoded, .null⟩
  | _ =>
      if isFailure decoded then
        .ok ⟨false, .null, errorValue decoded⟩
      else
        .ok ⟨true, decoded, .null⟩

theorem plain_text_preserved (text error : String)
    (unparsable : Json.parse text = .error error) :
    parseResultContent (.str text) =
      .ok (Json.mkObj [("output", .str text)]) := by
  change (match Json.parse text with
    | .ok value => Except.ok value
    | .error _ => Except.ok (Json.mkObj [("output", .str text)])) =
    Except.ok (Json.mkObj [("output", .str text)])
  rw [unparsable]

structure NativeCommand where
  conversationId : String
  terminalId : String
  commandId : Nat
  deriving Repr, BEq, DecidableEq, ReflBEq, LawfulBEq

structure Identity where
  conversationId : String
  turnId : Nat
  callId : String
  deriving Repr, BEq, DecidableEq

inductive ToolKind where
  | ordinary | terminalRun | terminalWrite
  deriving Repr, BEq, DecidableEq

def terminal : ToolKind → Bool
  | .ordinary => false
  | .terminalRun | .terminalWrite => true

inductive Phase where
  | pending | running | completed
  deriving Repr, BEq, DecidableEq

structure Row where
  identity : Identity
  kind : ToolKind
  phase : Phase := .pending
  native : Option NativeCommand := none
  delivered : List NativeCommand := []
  deriving Repr

inductive Event where
  | toolSnapshot (owner : Identity) (ready validArguments : Bool)
  | toolResult (owner : Identity) (native : Option NativeCommand)
  | buffersDelivered (native : NativeCommand)
  | terminalOutput (native : NativeCommand)
  | commandCreationFailed (owner : Identity)
  deriving Repr

-- The caller must emit buffersDelivered only AFTER it has acknowledged the
-- final ordered PTY packet. A bare native 'completed' is insufficient.
def finishDelivered (row : Row) : Row := by
  exact match row.native with
    | none => row
    | some native =>
        if terminal row.kind = true ∧ native.conversationId = row.identity.conversationId
          ∧ native ∈ row.delivered then
          { row with phase := .completed }
        else row

def step (row : Row) (event : Event) : Row :=
  if row.phase = .completed then row else
  match event with
  | .toolSnapshot owner ready validArguments =>
      if owner = row.identity ∧ ready = true ∧ validArguments = true then
        { row with phase := .running }
      else row
  | .toolResult owner native =>
      if owner ≠ row.identity then row
      else if terminal row.kind then finishDelivered { row with native := native }
      else { row with phase := .completed }
  | .buffersDelivered native =>
      finishDelivered { row with delivered := native :: row.delivered }
  | .terminalOutput _ => row
  | .commandCreationFailed owner =>
      if owner = row.identity then { row with phase := .completed } else row

theorem matching_ready_starts (row : Row) (h : row.phase = .pending) :
    (step row (.toolSnapshot row.identity true true)).phase = .running := by
  simp [step, h]

theorem unready_snapshot_ignored (row : Row) :
    step row (.toolSnapshot row.identity false true) = row := by
  by_cases h : row.phase = .completed
  · simp [step, h]
  · simp [step, h]

theorem invalid_arguments_snapshot_ignored (row : Row) :
    step row (.toolSnapshot row.identity true false) = row := by
  by_cases h : row.phase = .completed
  · simp [step, h]
  · simp [step, h]

theorem unrelated_result_ignored (row : Row) (owner : Identity)
    (native : Option NativeCommand) (h : owner ≠ row.identity) :
    step row (.toolResult owner native) = row := by
  by_cases completed : row.phase = .completed
  · simp [step, completed]
  · simp [step, completed, h]

theorem ordinary_result_completes (row : Row) (native : Option NativeCommand)
    (kind : row.kind = .ordinary) (active : row.phase ≠ .completed) :
    (step row (.toolResult row.identity native)).phase = .completed := by
  simp [step, active, kind, terminal]

theorem terminal_result_without_delivery_stays_running
    (row : Row) (native : NativeCommand)
    (kind : terminal row.kind = true) (active : row.phase = .running)
    (undelivered : row.delivered = []) :
    (step row (.toolResult row.identity (some native))).phase = .running := by
  simp [step, active, finishDelivered, kind, undelivered]

theorem terminal_delivery_completes (row : Row) (native : NativeCommand)
    (kind : terminal row.kind = true) (active : row.phase = .running)
    (bound : row.native = some native)
    (owner : native.conversationId = row.identity.conversationId) :
    (step row (.buffersDelivered native)).phase = .completed := by
  simp [step, active, finishDelivered, kind, bound, owner]

theorem wrong_command_cannot_finish (row : Row) (native other : NativeCommand)
    (active : row.phase = .running) (bound : row.native = some native)
    (empty : row.delivered = []) (different : other ≠ native) :
    (step row (.buffersDelivered other)).phase = .running := by
  have reverse : native ≠ other := Ne.symm different
  simp [step, active, finishDelivered, bound, empty, reverse]

theorem other_conversation_delivery_ignored (row : Row) (native : NativeCommand)
    (active : row.phase = .running)
    (bound : row.native = some native)
    (other : native.conversationId ≠ row.identity.conversationId) :
    (step row (.buffersDelivered native)).phase = .running := by
  simp [step, active, finishDelivered, bound, other]

theorem output_cannot_complete (row : Row) (native : NativeCommand) :
    step row (.terminalOutput native) = row := by
  by_cases completed : row.phase = .completed
  · simp [step, completed]
  · simp [step, completed]

theorem matching_creation_failure_finishes (row : Row)
    (h : row.phase ≠ .completed) :
    (step row (.commandCreationFailed row.identity)).phase = .completed := by
  simp [step, h]

theorem completed_is_terminal (row : Row) (event : Event)
    (h : row.phase = .completed) :
    step row event = row := by
  simp [step, h]

-- A terminal delivered marker may precede its native-ID-bearing tool result.
theorem terminal_result_after_delivery_completes
    (row : Row) (native : NativeCommand)
    (kind : terminal row.kind = true) (active : row.phase = .running)
    (owner : native.conversationId = row.identity.conversationId)
    (present : native ∈ row.delivered) :
    (step row (.toolResult row.identity (some native))).phase = .completed := by
  simp [step, active, finishDelivered, kind, owner, present]

end ToolStatus

#print axioms ToolStatus.firstValid_head
#print axioms ToolStatus.firstValid_typed
#print axioms ToolStatus.read_preserves_selected
#print axioms ToolStatus.required_missing_is_error
#print axioms ToolStatus.canonical_provider_independent
#print axioms ToolStatus.snapshot_id_sound
#print axioms ToolStatus.result_correlates_exactly
#print axioms ToolStatus.matching_ready_starts
#print axioms ToolStatus.unready_snapshot_ignored
#print axioms ToolStatus.invalid_arguments_snapshot_ignored
#print axioms ToolStatus.unrelated_result_ignored
#print axioms ToolStatus.ordinary_result_completes
#print axioms ToolStatus.terminal_result_without_delivery_stays_running
#print axioms ToolStatus.terminal_delivery_completes
#print axioms ToolStatus.wrong_command_cannot_finish
#print axioms ToolStatus.other_conversation_delivery_ignored
#print axioms ToolStatus.output_cannot_complete
#print axioms ToolStatus.matching_creation_failure_finishes
#print axioms ToolStatus.completed_is_terminal
#print axioms ToolStatus.terminal_result_after_delivery_completes
