import experment_1.ProtocolHistoryRoundTripCases

/-!
The protocol-agnostic inbound decoder JSON is exported from the same actual
JSON values used in Lean proofs. This is a **formal reference fixture**, not a
claim that C++ or DB adapters already load the rules.
-/

open Lean Experiment1.ProtocolHistoryRoundTripCases

def inboundRules : Json := Json.mkObj [
  ("chat_completions", chatDecoder),
  ("responses", responsesDecoder)]

def main (args : List String) : IO Unit := do
  let write := args.contains "--write"
  let filename : System.FilePath := "rules/history/inbound.json"
  if write then
    IO.FS.createDirAll "rules/history"
    IO.FS.writeFile filename (inboundRules.pretty ++ "\n")
  let source ← IO.FS.readFile filename
  match Json.parse source with
  | .error reason => throw <| IO.userError s!"inbound rules invalid JSON: {reason}"
  | .ok actual =>
      unless actual == inboundRules do
        throw <| IO.userError "inbound rules differ from Lean's verified decoder JSON"
  IO.println "PASS: inbound JSON codec rules match Lean specifications"
