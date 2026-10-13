import experment_1.ToolRuleJson

/-!
# Parsed JSON configuration -> completed tool call -> runtime envelope

These test the actual JSON rule decoder, not manually constructed Rule structs.
The original tool definition is intentionally NEVER provided to the parser.
We test 5 distinct provider response layouts against the SAME evaluator.
-/

namespace Experiment1.ToolRuleJsonCases

open Lean
open Experiment1.ToolRuleJson

def jsonOrNull (bytes : String) : Json :=
  match Json.parse bytes with
  | .ok value => value
  | .error _ => .null

def chatRuleJson : Json := jsonOrNull
  "{\"items\":[\"choices\",0,\"message\",\"tool_calls\"],\"where\":{\"path\":[\"type\"],\"equals\":\"function\"},\"id\":[\"id\"],\"name\":[\"function\",\"name\"],\"arguments\":[\"function\",\"arguments\"]}"

def responsesRuleJson : Json := jsonOrNull
  "{\"items\":[\"output\"],\"where\":{\"path\":[\"type\"],\"equals\":\"function_call\"},\"id\":[\"call_id\"],\"name\":[\"name\"],\"arguments\":[\"arguments\"]}"

def anthropicRuleJson : Json := jsonOrNull
  "{\"items\":[\"content\"],\"where\":{\"path\":[\"type\"],\"equals\":\"tool_use\"},\"id\":[\"id\"],\"name\":[\"name\"],\"arguments\":[\"input\"]}"

def cohereRuleJson : Json := jsonOrNull
  "{\"items\":[\"message\",\"tool_calls\"],\"id\":[\"id\"],\"name\":[\"function\",\"name\"],\"arguments\":[\"function\",\"arguments\"]}"

def geminiRuleJson : Json := jsonOrNull
  "{\"items\":[\"candidates\",0,\"content\",\"parts\"],\"where\":{\"path\":[\"functionCall\"],\"exists\":true},\"id\":null,\"name\":[\"functionCall\",\"name\"],\"arguments\":[\"functionCall\",\"args\"]}"

-- Encoded text arguments in three formats; structured JSON in two others.
def chatResponse : Json := jsonOrNull
  "{\"choices\":[{\"message\":{\"tool_calls\":[{\"id\":\"chat-1\",\"type\":\"function\",\"function\":{\"name\":\"edit_file\",\"arguments\":\"{\\\"x\\\":1}\"}}]}}]}"

def responsesResponse : Json := jsonOrNull
  "{\"output\":[{\"type\":\"message\",\"content\":[]},{\"type\":\"function_call\",\"call_id\":\"resp-1\",\"name\":\"edit_file\",\"arguments\":\"{\\\"x\\\":1}\"}]}"

def anthropicResponse : Json := jsonOrNull
  "{\"content\":[{\"type\":\"text\",\"text\":\"Hello\"},{\"type\":\"tool_use\",\"id\":\"anthro-1\",\"name\":\"edit_file\",\"input\":{\"x\":1}}]}"

def cohereResponse : Json := jsonOrNull
  "{\"message\":{\"tool_calls\":[{\"id\":\"cohere-1\",\"function\":{\"name\":\"edit_file\",\"arguments\":\"{\\\"x\\\":1}\"}}]}}"

def geminiResponse : Json := jsonOrNull
  "{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello\"},{\"functionCall\":{\"name\":\"edit_file\",\"args\":{\"x\":1}}}]}}]}"

-- Guard the *real JSON syntax* to catch escaping mistakes in test fixtures.
#guard !chatRuleJson.isNull && !responsesRuleJson.isNull
#guard !anthropicRuleJson.isNull && !cohereRuleJson.isNull
#guard !geminiRuleJson.isNull
#guard !chatResponse.isNull && !responsesResponse.isNull
#guard !anthropicResponse.isNull && !cohereResponse.isNull
#guard !geminiResponse.isNull

def hasOneCall (rules response : Json) (scope : String) : Bool :=
  match runtimePackets rules response scope with
  | .ok [packet] =>
      match (packet.getObjVal? "function").toOption with
      | none => false
      | some function =>
          (function.getObjVal? "name").toOption == some (.str "edit_file") &&
          (function.getObjVal? "arguments").toOption == some (.str "{\"x\":1}")
  | _ => false

-- The SAME runtime packet emerges from five different provider wire layouts.
#guard hasOneCall chatRuleJson chatResponse "session-5"
#guard hasOneCall responsesRuleJson responsesResponse "session-5"
#guard hasOneCall anthropicRuleJson anthropicResponse "session-5"
#guard hasOneCall cohereRuleJson cohereResponse "session-5"
#guard hasOneCall geminiRuleJson geminiResponse "session-5"

def firstId (rules response : Json) (scope : String) : Option Json :=
  match runtimePackets rules response scope with
  | .ok [packet] => (packet.getObjVal? "id").toOption
  | _ => none

-- When a server does not supply call IDs, the caller gives a scoped ID.
#guard firstId geminiRuleJson geminiResponse "session-5" ==
  some (.str "session-5/1")

-- No implicit guessed ID when caller did not provide its own scope.
#guard (match runtimePackets geminiRuleJson geminiResponse "" with
  | .error _ => true
  | .ok _ => false)

-- Missing original arguments or invalid encoded JSON MUST NOT reach runtime.
def missingArgs : Json := jsonOrNull
  "{\"content\":[{\"type\":\"tool_use\",\"id\":\"a\",\"name\":\"edit_file\"}]}"
def invalidArgs : Json := jsonOrNull
  "{\"output\":[{\"type\":\"function_call\",\"call_id\":\"b\",\"name\":\"edit_file\",\"arguments\":\"{\\\"x\\\":1\"}]}"

#guard (match runtimePackets anthropicRuleJson missingArgs "s" with
  | .error _ => true
  | .ok _ => false)
#guard (match runtimePackets responsesRuleJson invalidArgs "s" with
  | .error _ => true
  | .ok _ => false)

-- A syntactically wrong rule cannot become a usable parser by guessing paths.
def invalidRule : Json := jsonOrNull
  "{\"items\":[\"output\"],\"id\":[\"call_id\"],\"name\":[\"name\"]}"
#guard (match decodeRule invalidRule with
  | .error _ => true
  | .ok _ => false)

-- Two distinct tool calls in the same response stay distinct and ordered.
def multiResponse : Json := jsonOrNull
  "{\"content\":[{\"type\":\"tool_use\",\"id\":\"a\",\"name\":\"edit_file\",\"input\":{\"x\":1}},{\"type\":\"tool_use\",\"id\":\"b\",\"name\":\"edit_file\",\"input\":{\"x\":2}}]}"

#guard (match runtimePackets anthropicRuleJson multiResponse "s" with
  | .ok [first, second] =>
      (first.getObjVal? "id").toOption == some (.str "a") &&
      (second.getObjVal? "id").toOption == some (.str "b")
  | _ => false)

end Experiment1.ToolRuleJsonCases
