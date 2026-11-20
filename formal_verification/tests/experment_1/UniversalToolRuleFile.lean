import experment_1.UniversalToolDSL
import experment_1.UniversalToolDSLCases

/-!
Fail when the production-intended JSON DSL changes without updating the
proof cases. Also check that the one universal provider-facing tool definition
keeps arguments as a whole open object instead of listing MCP parameters.
-/

open Lean
open Experiment1.UniversalToolDSL

def main : IO Unit := do
  let ruleBytes ← IO.FS.readFile "rules/tool_dispatch/universal.json"
  let rule ← match Json.parse ruleBytes with
    | .ok rule => pure rule
    | .error reason => throw (IO.userError reason)
  unless rule == Experiment1.UniversalToolDSLCases.spec do
    throw (IO.userError "UniversalTool JSON DSL differs from verified Lean cases")
  if (decodeRule rule).toOption.isNone then
    throw (IO.userError "UniversalTool JSON DSL is not decodable")
  let definitionBytes ← IO.FS.readFile "../package/tools/src/tool_definitions.json"
  let allDefinitions ← match Json.parse definitionBytes with
    | .ok definition => pure definition
    | .error reason => throw (IO.userError reason)
  let some entries := allDefinitions.getArr?.toOption
    | throw (IO.userError "Production function catalog must be an array")
  unless entries.size == 2 do
    throw (IO.userError "Provider must publish exactly two tools")
  let some load := entries[0]? | throw (IO.userError "Missing Load")
  let some definition := entries[1]? | throw (IO.userError "Missing Execute")
  let some loadFn := (load.getObjVal? "function").toOption
    | throw (IO.userError "Missing Load function")
  unless (loadFn.getObjVal? "name").toOption == some (.str "Load") do
    throw (IO.userError "Provider must publish Load first")
  let some loadParams := (loadFn.getObjVal? "parameters").toOption
    | throw (IO.userError "Load lacks fixed manager schema")
  let some loadProperties := (loadParams.getObjVal? "properties").toOption
    | throw (IO.userError "Load lacks action")
  let some action := (loadProperties.getObjVal? "action").toOption
    | throw (IO.userError "Load must offer action")
  unless (action.getObjVal? "enum").toOption ==
      some (json% ["list_native", "list_mcp", "native", "mcp"]) do
    throw (IO.userError "Load actions differ from the fixed production contract")
  let some function := (definition.getObjVal? "function").toOption
    | throw (IO.userError "Missing universal function definition")
  let some name := (function.getObjVal? "name").toOption
    | throw (IO.userError "Missing universal function name")
  unless name == Json.str "Execute" do
    throw (IO.userError "Second provider function must be Execute")
  unless (function.getObjVal? "strict").toOption == some (.bool false) do
    throw (IO.userError "Execute arbitrary MCP data requires non-strict function mode")
  let some params := (function.getObjVal? "parameters").toOption
    | throw (IO.userError "Missing universal tool parameters")
  let some properties := (params.getObjVal? "properties").toOption
    | throw (IO.userError "Missing universal tool properties")
  let some calls := (properties.getObjVal? "calls").toOption
    | throw (IO.userError "Missing Execute calls array")
  unless (calls.getObjVal? "type").toOption == some (.str "array") &&
      (calls.getObjVal? "minItems").toOption == some (toJson (1 : Nat)) &&
      (calls.getObjVal? "maxItems").toOption == some (toJson (64 : Nat)) do
    throw (IO.userError "Execute batch limits differ from native validation")
  let some item := (calls.getObjVal? "items").toOption
    | throw (IO.userError "Missing Execute call item schema")
  let some fields := (item.getObjVal? "properties").toOption
    | throw (IO.userError "Missing Execute child properties")
  unless (item.getObjVal? "required").toOption == some (json% ["id", "tool", "data"]) do
    throw (IO.userError "Execute child identity/tool/data must be required")
  let some data := (fields.getObjVal? "data").toOption
    | throw (IO.userError "Missing Execute child data object")
  unless (data.getObjVal? "type").toOption == some (.str "object") &&
      (data.getObjVal? "additionalProperties").toOption == some (.bool true) do
    throw (IO.userError "Execute data must permit every MCP-specific field")
  unless (properties.getObjVal? "path").toOption.isNone do
    throw (IO.userError "Execute DSL must not have a schema-log path")
  unless (properties.getObjVal? "action").toOption.isNone &&
      (properties.getObjVal? "schema_path").toOption.isNone &&
      (properties.getObjVal? "arguments").toOption.isNone do
    throw (IO.userError "Removed schema action or argument conversion was reintroduced")
  let some required := (params.getObjVal? "required").toOption
    | throw (IO.userError "Missing Execute required parameters")
  unless required == (json% ["calls"]) do
    throw (IO.userError "Execute must require only the calls batch")
  IO.println "PASS: Production Load + Execute schema and lossless child data routing"
