import Lean
import experment_1.ToolRuleJson

/-!
The provider sees exactly two functions: Load and Execute. Execute contains
one or more {id, tool, data} children. This module verifies the child route:
the trusted native router extracts data unchanged and resolves the target.
Load returns complete original native/MCP schemas directly in model text.
-/

namespace Experiment1.UniversalToolDSL

open Lean
open Experiment1.ToolRuleJson (getAt readPath readText)

abbrev Path := Experiment1.ToolRuleJson.Path

structure Rule where
  tool : Path
  data : Path
  deriving Repr

def decodeRule (document : Json) : Except String Rule := do
  let tool ← readPath (← document.getObjVal? "tool")
  let data ← readPath (← document.getObjVal? "data")
  if tool.isEmpty || data.isEmpty then
    throw "Execute child DSL paths must be nonempty"
  return ⟨tool, data⟩

structure Invocation where
  tool : String
  data : Json
  deriving BEq

def decode (rule : Rule) (request : Json) : Except String Invocation := do
  let some name := readText request rule.tool
    | throw "Execute child tool is missing"
  if name.isEmpty then throw "Execute child tool cannot be empty"
  let some data := getAt request rule.data
    | throw "Execute child data is missing"
  let .obj _ := data
    | throw "Execute child data must be a full original arguments object"
  return ⟨name, data⟩

theorem decode_keeps_data (rule : Rule) (request : Json)
    (name : String) (args : Json)
    (hName : readText request rule.tool = some name)
    (hNonempty : name.isEmpty = false)
    (hData : getAt request rule.data = some args)
    (hObject : ∃ fields, args = .obj fields) :
    decode rule request = .ok ⟨name, args⟩ := by
  rcases hObject with ⟨fields, rfl⟩
  simp [decode, hName, hNonempty, hData] <;> rfl

inductive Target where
  | local (name : String)
  | mcp (serverId generation originalName : String)
  deriving BEq

structure Route where
  alias : String
  target : Target
  definition : Json
  deriving BEq

-- The original MCP inputSchema is copied as an opaque JSON value. The DSL
-- never lists or interprets MCP-specific parameter names or nested fields.
def mcpDefinition (alias description : String) (inputSchema : Json) : Json :=
  Json.mkObj [("type", .str "function"),
    ("function", Json.mkObj [
      ("name", .str alias), ("description", .str description),
      ("parameters", inputSchema)])]

def schemaOf (definition : Json) : Option Json := do
  let function ← (definition.getObjVal? "function").toOption
  (function.getObjVal? "parameters").toOption

theorem arbitrary_mcp_schema_is_preserved (alias description : String)
    (schema : Json) :
    schemaOf (mcpDefinition alias description schema) = some schema := by
  rfl

def findRoute (catalog : List Route) (alias : String) : Option Route :=
  catalog.find? (fun route => route.alias == alias)

structure Planned where
  target : Target
  callId : String
  data : Json
  deriving BEq

def dispatch (catalog : List Route) (id : String)
    (request : Invocation) : Except String Planned :=
  match findRoute catalog request.tool with
  | none => .error "Unknown or unloaded tool"
  | some route => .ok ⟨route.target, id, request.data⟩

def evaluate (document : Json) (catalog : List Route)
    (id : String) (request : Json) : Except String Planned := do
  let rule ← decodeRule document
  dispatch catalog id (← decode rule request)

def dispatchBatch (catalog : List Route) (parentId : String) :
    Nat → List Invocation → Except String (List Planned)
  | _, [] => .ok []
  | index, head :: tail => do
      let first ← dispatch catalog (parentId ++ "/child/" ++ toString index) head
      let rest ← dispatchBatch catalog parentId (index + 1) tail
      pure (first :: rest)

theorem empty_batch_has_no_child_results (catalog : List Route)
    (parentId : String) (index : Nat) :
    dispatchBatch catalog parentId index [] = .ok [] := by rfl

theorem dispatch_preserves_exact_data_and_id
    (catalog : List Route) (id : String) (request : Invocation)
    (planned : Planned) (ok : dispatch catalog id request = .ok planned) :
    planned.callId = id ∧ planned.data = request.data := by
  unfold dispatch at ok
  cases found : findRoute catalog request.tool with
  | none => simp [found] at ok
  | some route =>
      simp [found] at ok
      cases ok
      exact ⟨rfl, rfl⟩

theorem unknown_tool_is_rejected (catalog : List Route) (id : String)
    (request : Invocation) (missing : findRoute catalog request.tool = none) :
    dispatch catalog id request = .error "Unknown or unloaded tool" := by
  simp [dispatch, missing]

theorem trusted_route_is_exact (catalog : List Route) (id : String)
    (request : Invocation) (route : Route)
    (found : findRoute catalog request.tool = some route) :
    dispatch catalog id request = .ok ⟨route.target, id, request.data⟩ := by
  simp [dispatch, found]

-- Schema changes do not change dispatch or original arguments.
theorem arbitrary_schema_same_dispatch (route : Route) (left right : Json)
    (id : String) (request : Invocation)
    (same : request.tool = route.alias) :
    dispatch [{route with definition := left}] id request =
      dispatch [{route with definition := right}] id request := by
  simp [dispatch, findRoute, same]

structure State where
  providerDefinitions : Json
  catalog : List Route
  deriving BEq

-- Load is a separate fixed provider tool. It supplies trusted imported
-- routes and original schemas; Execute alone dispatches child calls.
def registerLoaded (state : State) (imported : List Route) : State :=
  { state with catalog := state.catalog ++ imported }

theorem loading_never_changes_provider_definitions
    (state : State) (imported : List Route) :
    (registerLoaded state imported).providerDefinitions = state.providerDefinitions := by
  rfl

-- The fixed ListMcp tool's result is the original server-list value.
def listMcpResult (original : Json) : Json := original

theorem list_result_is_not_transformed (original : Json) :
    listMcpResult original = original := by rfl

-- The managers return full native/MCP function definitions directly, unlike
-- the previous design requiring a log file or provider schema replacement.
def loadToolResult (status group : String) (definitions : Json) : Json :=
  Json.mkObj [("status", .str status), ("group", .str group),
    ("definitions", definitions)]

def loadMcpResult (servers tools definitions : Json) : Json :=
  Json.mkObj [("status", .str "loaded"), ("servers", servers),
    ("tools", tools), ("definitions", definitions)]

def returnedDefinitions (result : Json) : Option Json :=
  (result.getObjVal? "definitions").toOption

theorem group_load_returns_full_schema (status group : String)
    (definitions : Json) :
    returnedDefinitions (loadToolResult status group definitions) =
      some definitions := by rfl

theorem mcp_load_returns_full_schema (servers tools definitions : Json) :
    returnedDefinitions (loadMcpResult servers tools definitions) =
      some definitions := by rfl

end Experiment1.UniversalToolDSL
