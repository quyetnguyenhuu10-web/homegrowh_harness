import experment_1.UniversalToolDSL

namespace Experiment1.UniversalToolDSLCases

open Lean Experiment1.UniversalToolDSL

def spec : Json := json% {"tool":["tool"],"data":["data"]}

def inputSchema : Json := json% {
  "type": "object",
  "$defs": {"condition": {"type": "object", "additionalProperties": true}},
  "properties": {
    "filter": {"oneOf":[{"type":"array","items":{"$ref":"#/$defs/condition"}},
                       {"type":"null"}]},
    "custom/field": {"type":"object","additionalProperties":true},
    "attachments": {"type":"array","items":{"type":"object"}}
  },
  "required":["custom/field"]
}

def complexData : Json := json% {
  "filter":[{"$and":[true, {"$between":[-1.2,3.4]}]}, null],
  "custom/field":{"not-a-normal-name":{"x":["hello", false, null]}},
  "attachments":[{"payload":{"base64":"AA==", "headers":{"x-🔥":"yes"}}}],
  "unexpected_vendor_extensions":[[1,2], {"β":{"Ω":"yes"}}]
}

def mcpRoute : Route := {
  alias := "mcp_vec_search"
  target := .mcp "server-a" "generation-9" "vector/search"
  definition := mcpDefinition "mcp_vec_search" "search" inputSchema
}

def computerRoute : Route := {
  alias := "ComputerScanWindows"
  target := .local "ComputerScanWindows"
  definition := json% {"type":"function","function":{"name":"ComputerScanWindows",
    "parameters":{"type":"object","properties":{"visible_only":{"type":"boolean"}}}}}
}

def extensionRoute : Route := {
  alias := "ExtensionList"
  target := .local "ExtensionList"
  definition := json% {"type":"function","function":{"name":"ExtensionList",
    "parameters":{"type":"object","properties":{}}}}
}

def initial : State := {
  providerDefinitions := json% [
    {"type":"function","function":{"name":"Load"}},
    {"type":"function","function":{"name":"Execute"}}
  ]
  catalog := []
}

def envelope (name : String) (data : Json) : Json :=
  Json.mkObj [("tool", .str name), ("data", data)]

#guard (decodeRule spec).toOption.isSome
#guard schemaOf mcpRoute.definition == some inputSchema
#guard listMcpResult (json% {"servers":[{"id":"server-a"}]}) ==
  (json% {"servers":[{"id":"server-a"}]})

-- Load action=mcp returns complete original function definitions;
-- the next request routes the imported tool within an Execute child.
def loadMcpDefinitions := Json.arr #[mcpRoute.definition]
#guard returnedDefinitions (loadMcpResult (json% ["server-a"])
  (json% ["mcp_vec_search"]) loadMcpDefinitions) == some loadMcpDefinitions

def loadedMcp := registerLoaded initial [mcpRoute]
#guard (evaluate spec initial.catalog "before"
  (envelope "mcp_vec_search" complexData)).toOption.isNone
#guard (evaluate spec loadedMcp.catalog "after"
  (envelope "mcp_vec_search" complexData)).toOption ==
    some ⟨.mcp "server-a" "generation-9" "vector/search", "after", complexData⟩

-- Load action=native is the fixed manager for computer_use and extension; its
-- results contain their *entire* original schemas without changing providers.
#guard returnedDefinitions
  (loadToolResult "loaded" "computer_use" (.arr #[computerRoute.definition])) ==
  some (.arr #[computerRoute.definition])
#guard returnedDefinitions
  (loadToolResult "loaded" "extension" (.arr #[extensionRoute.definition])) ==
  some (.arr #[extensionRoute.definition])

def loadedNative := registerLoaded (registerLoaded initial [computerRoute])
  [extensionRoute]
#guard (evaluate spec loadedNative.catalog "scan"
  (envelope "ComputerScanWindows" (json% {"visible_only":false}))).toOption ==
  some ⟨.local "ComputerScanWindows", "scan", json% {"visible_only":false}⟩
#guard (evaluate spec loadedNative.catalog "extensions"
  (envelope "ExtensionList" (json% {}))).toOption ==
  some ⟨.local "ExtensionList", "extensions", json% {}⟩
#guard loadedMcp.providerDefinitions == initial.providerDefinitions
#guard loadedNative.providerDefinitions == initial.providerDefinitions
#guard (dispatchBatch loadedMcp.catalog "provider-execute" 0 [
  ⟨"mcp_vec_search", complexData⟩,
  ⟨"mcp_vec_search", json% {"another": [1, true, null]}⟩
]).toOption == some [
  ⟨.mcp "server-a" "generation-9" "vector/search",
    "provider-execute/child/0", complexData⟩,
  ⟨.mcp "server-a" "generation-9" "vector/search",
    "provider-execute/child/1", json% {"another": [1, true, null]}⟩
]

-- Invalid data, unknown names, and management tools cannot go through DSL.
#guard (evaluate spec initial.catalog "manager"
  (envelope "LoadMcp" (json% {"servers":["server-a"]}))).toOption.isNone
#guard (evaluate spec loadedMcp.catalog "unknown"
  (envelope "fake_tool" (json% {}))).toOption.isNone
#guard (evaluate spec loadedMcp.catalog "no-data"
  (Json.mkObj [("tool", .str "mcp_vec_search")])).toOption.isNone
#guard (evaluate spec loadedMcp.catalog "wrong-data"
  (envelope "mcp_vec_search" (json% [1,2]))).toOption.isNone
#guard (decodeRule (json% {"tool":[],"data":["data"]})).toOption.isNone

end Experiment1.UniversalToolDSLCases
