import experment_1.HistoryRuleJsonCases

/-!
Export the exact JSON values used by verified Lean fixtures, or verify that
on-disk JSON rule files still match. Run with `--write` only to regenerate.
-/

open Lean Experiment1.HistoryRuleJsonCases

def expectedFiles : List (String × Json) := [
  ("openai.json", Json.mkObj [
    ("chat_completions", chatSpec), ("responses", responsesSpec)]),
  -- NanoGPT exposes the OpenAI-compatible Chat Completions and Responses
  -- request shapes for this canonical text/tool-call history subset.
  ("nanoGPT.json", Json.mkObj [
    ("chat_completions", chatSpec), ("responses", genericResponsesSpec)]),
  ("deepseek.json", Json.mkObj [
    ("chat_completions", deepSeekSpec),
    ("responses", deepSeekResponsesSpec)])]

def main (args : List String) : IO Unit := do
  let write := args.contains "--write"
  let directory : System.FilePath := "rules/history"
  if write then IO.FS.createDirAll directory
  for (filename, expected) in expectedFiles do
    let path := directory / filename
    if write then IO.FS.writeFile path (expected.pretty ++ "\n")
    let raw ← IO.FS.readFile path
    match Json.parse raw with
    | .error reason => throw <| IO.userError s!"{filename}: invalid JSON ({reason})"
    | .ok actual =>
        unless actual == expected do
          throw <| IO.userError s!"{filename}: differs from Lean-verified rules"
  IO.println s!"PASS: {expectedFiles.length} history JSON files match Lean specifications"
