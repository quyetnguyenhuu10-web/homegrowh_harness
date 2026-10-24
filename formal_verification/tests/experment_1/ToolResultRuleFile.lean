import experment_1.ToolResultJsonCases

open Lean Experiment1.ToolResultJson Experiment1.ToolResultJsonCases

def main : IO Unit := do
  let source ← IO.FS.readFile "../configs/tool_results.json"
  let .ok actual := Json.parse source
    | throw <| IO.userError "Invalid production tool-results JSON"
  -- The Lean proof covers selectors/predicates. Tagged serialization is a
  -- separate format extension exercised by C++/JS parity tests; do not claim
  -- that these extraction proofs establish correctness of the formatter.
  let .ok format := actual.getObjValAs? String "format"
    | throw <| IO.userError "Production tool-results JSON has no format"
  unless format == "tagged_text_v1" do
    throw <| IO.userError "Unknown production tool-result format"
  let .ok rules := actual.getObjVal? "rules"
    | throw <| IO.userError "Missing production selector rules"
  let .ok fields := actual.getObjVal? "remove_fields"
    | throw <| IO.userError "Missing production field policy"
  let selectors := Json.mkObj [("rules", rules), ("remove_fields", fields)]
  unless selectors == runtimeSpec do
    throw <| IO.userError "Production tool-results selectors differ from Lean-verified rules"
  let .ok _ := decodeConfiguration selectors
    | throw <| IO.userError "Production tool-results rule did not decode"
  for text in ["first\n\nsecond\\n\"quoted\"", "", "Xin chào!\r\nD:\\tools"] do
    unless (extractFromJson selectors (executablePayload text)).toOption == some (some text) do
      throw <| IO.userError "Production JSON changed selected text"
  IO.println "PASS: deployed tagged format and kernel-verified selector rules"
