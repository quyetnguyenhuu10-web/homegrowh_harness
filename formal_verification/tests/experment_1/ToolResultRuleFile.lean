import experment_1.ToolResultJsonCases

open Lean Experiment1.ToolResultJson Experiment1.ToolResultJsonCases

def main : IO Unit := do
  let source ← IO.FS.readFile "../configs/tool_results.json"
  let .ok actual := Json.parse source
    | throw <| IO.userError "Invalid production tool-results JSON"
  unless actual == runtimeSpec do
    throw <| IO.userError "Production tool-results JSON differs from Lean-verified rules"
  let .ok _ := decodeConfiguration actual
    | throw <| IO.userError "Production tool-results rule did not decode"
  for text in ["first\n\nsecond\\n\"quoted\"", "", "Xin chào!\r\nD:\\tools"] do
    unless (extractFromJson actual (executablePayload text)).toOption == some (some text) do
      throw <| IO.userError "Production JSON changed selected text"
  IO.println "PASS: production tool-results JSON matches kernel-verified rule fixtures"
