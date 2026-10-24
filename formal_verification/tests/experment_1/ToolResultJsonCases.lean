import experment_1.ToolResultJson

namespace Experiment1.ToolResultJsonCases

open Lean Experiment1.ToolResultJson

def path (steps : List Json) : Json := .arr steps.toArray

def condition (steps : List Json) (op : String) (expected : Json) : Json :=
  Json.mkObj [("path", path steps), (op, expected)]

def textConditions (basePath : List Json) : List Json := [
  condition (basePath ++ [.str "title"]) "exists" (.bool true),
  condition (basePath ++ [.str "metadata"]) "exists" (.bool true),
  condition (basePath ++ [.str "output"]) "type" (.str "string"),
  condition (basePath ++ [.str "ansiOutput"]) "exists" (.bool false),
  condition (basePath ++ [.str "terminalOutput"]) "exists" (.bool false)]

def rule (conditions : List Json) (steps : List Json) : Json :=
  Json.mkObj [("when", .arr conditions.toArray), ("text", path steps)]

def runtimeSpec : Json := Json.mkObj [
  ("rules", .arr #[
    rule ([
      condition [.str "results"] "length" (toJson (1 : Nat)),
      condition [.str "results", toJson (0 : Nat), .str "ok"] "equals" (.bool true),
      condition [.str "results", toJson (0 : Nat), .str "error"] "equals" .null,
      condition [.str "results", toJson (0 : Nat), .str "value", .str "modelText"] "type" (.str "string")])
      [.str "results", toJson (0 : Nat), .str "value", .str "modelText"],
    rule ([
      condition [.str "results"] "length" (toJson (1 : Nat)),
      condition [.str "results", toJson (0 : Nat), .str "ok"] "equals" (.bool false),
      condition [.str "results", toJson (0 : Nat), .str "error", .str "data", toJson (0 : Nat), .str "modelText"] "type" (.str "string")])
      [.str "results", toJson (0 : Nat), .str "error", .str "data", toJson (0 : Nat), .str "modelText"],
    rule (textConditions []) [.str "output"],
    rule ([
      condition [.str "results"] "length" (toJson (1 : Nat)),
      condition [.str "results", toJson (0 : Nat), .str "ok"] "equals" (.bool true),
      condition [.str "results", toJson (0 : Nat), .str "error"] "equals" .null]
      ++ textConditions [.str "results", toJson (0 : Nat), .str "value"])
      [.str "results", toJson (0 : Nat), .str "value", .str "output"]]),
  ("remove_fields", .arr #[])]

def directPayload (text : String) : Json := Json.mkObj [
  ("title", .str "file"), ("metadata", Json.mkObj []), ("output", .str text)]

def executablePayload (text : String) : Json := Json.mkObj [
  ("results", .arr #[Json.mkObj [
    ("ok", .bool true), ("error", .null), ("value", directPayload text)]]),
  ("version", toJson (1 : Nat))]

def renamedSpec : Json := Json.mkObj [
  ("rules", .arr #[rule
    [condition [.str "packets", toJson (1 : Nat), .str "success"] "equals" (.bool true)]
    [.str "packets", toJson (1 : Nat), .str "body", .str "bytes"]]),
  ("remove_fields", .arr #[.str "paint"])]

def renamedPayload (text : String) : Json := Json.mkObj [
  ("packets", .arr #[.null, Json.mkObj [
    ("success", .bool true), ("body", Json.mkObj [("bytes", .str text)])]])]

-- Kernel-checked for arbitrary strings, including newlines, quotes, Unicode
-- and literal backslashes. These proofs use no native_decide or sorry.
theorem direct_text_for_all (text : String) :
    extractFromJson runtimeSpec (directPayload text) = .ok (some text) := by rfl

theorem executable_text_for_all (text : String) :
    extractFromJson runtimeSpec (executablePayload text) = .ok (some text) := by rfl

theorem renamed_text_for_all (text : String) :
    extractFromJson renamedSpec (renamedPayload text) = .ok (some text) := by rfl

#guard (extractFromJson runtimeSpec (directPayload "first\n\nsecond\\n\"quoted\"")).toOption ==
  some (some "first\n\nsecond\\n\"quoted\"")
#guard (extractFromJson runtimeSpec (renamedPayload "wrong paths")).toOption == some none
#guard (extractFromJson renamedSpec (renamedPayload "changed keys and index")).toOption ==
  some (some "changed keys and index")

def failedPayload : Json := Json.mkObj [("results", .arr #[Json.mkObj [
  ("ok", .bool false), ("error", Json.mkObj [("code", toJson (5 : Nat))]),
  ("value", directPayload "must not hide error")]])]

#guard (extractFromJson runtimeSpec failedPayload).toOption == some none
#guard (extractFromJson runtimeSpec (Json.mkObj [("results", .arr #[
  Json.mkObj [("ok", .bool true), ("error", .null), ("value", directPayload "one")],
  Json.mkObj [("ok", .bool true), ("error", .null), ("value", directPayload "two")]
  ])])).toOption == some none
#guard (extractFromJson renamedSpec (Json.mkObj [("packets", .arr #[.null,
  Json.mkObj [("success", .bool true), ("body", Json.mkObj [("bytes", toJson (12 : Nat))])]
  ])])).toOption.isNone
#guard (extractFromJson renamedSpec (Json.mkObj [("packets", .arr #[.null,
  Json.mkObj [("success", .bool true), ("body", Json.mkObj [])]
  ])])).toOption.isNone
#guard (decodeConfiguration (Json.mkObj [
  ("rules", .arr #[rule [] [.str "packets", .num (-1)]]),
  ("remove_fields", .arr #[])])).toOption.isNone
#guard (decodeConfiguration (Json.mkObj [
  ("rules", .arr #[rule [condition [.str "ok"] "equalz" (.bool true)] [.str "output"]]),
  ("remove_fields", .arr #[])])).toOption.isNone

end Experiment1.ToolResultJsonCases
