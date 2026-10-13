import experment_1.HistoryRuleJson

/-!
# Protocol wire -> shared DB row -> target protocol history

The input decoder and output encoder are **JSON rule values**. One decoder
interprets a list of completed protocol items and reconstructs the repository's
canonical {role, content, tool_calls, tool_call_id} message rows. The existing
HistoryRuleJson interpreter then serializes those rows for an arbitrary target.

This is a model of *completed* messages, not a proof of SSE framing, SQLite
transactions, C++ refinement, or lossless preservation of opaque reasoning.
Responses has no general inverse if distinct adjacent assistant messages lose
their boundary; our concrete round trips use unambiguous message boundaries.
-/

namespace Experiment1.ProtocolHistoryRoundTrip

open Lean
open Experiment1.HistoryRuleJson (convertHistory emitValue atPath readRequired)

inductive Piece where
  | row (message : Json)
  | assistantText (content : Json)
  | assistantCall (call : Json)
  deriving BEq

def matchesRule (selector item : Json) : Except String Bool := do
  let path ← readRequired selector "path"
  let expected ← readRequired selector "equals"
  return (← atPath item path) == some expected

-- All vendor-specific selectors and projections come from the decoder JSON.
def selectCase : List Json → Json → Except String (Option Json)
  | [], _ => .ok none
  | rule :: rest, item => do
      if ← matchesRule (← readRequired rule "when") item then
        if (← selectCase rest item).isSome then
          throw "ambiguous inbound protocol rules"
        else return some rule
      else selectCase rest item

def decodeItem (decoder item : Json) : Except String Piece := do
  let cases ← (← readRequired decoder "cases").getArr?
  let some rule ← selectCase cases.toList item
    | throw "unrecognized completed protocol item"
  let projected ← emitValue (← readRequired rule "emit") item
  let kind ← (← readRequired rule "kind").getStr?
  match kind with
  | "row" => return .row projected
  | "assistant_text" => return .assistantText projected
  | "assistant_call" => return .assistantCall projected
  | _ => throw "invalid inbound protocol kind"

def canonicalCall (id name args : Json) : Json := Json.mkObj [
  ("id", id), ("type", .str "function"),
  ("function", Json.mkObj [("name", name), ("arguments", args)])]

def assistantWithCall (previous call : Json) : Json := Id.run do
  let oldCalls := match previous.getObjVal? "tool_calls" with
    | .ok (.arr values) => values
    | _ => #[]
  let mut fields := [
    ("role", Json.str "assistant"), ("tool_calls", Json.arr (oldCalls.push call))]
  if let .ok content := previous.getObjVal? "content" then
    fields := ("content", content) :: fields
  if let .ok reasoning := previous.getObjVal? "reasoning_content" then
    fields := ("reasoning_content", reasoning) :: fields
  return Json.mkObj fields

def appendCall (messages : List Json) (call : Json) : List Json :=
  match messages.reverse with
  | [] => [assistantWithCall (json% {"role":"assistant"}) call]
  | previous :: before =>
      if (match previous.getObjVal? "role" with
          | .ok (.str "assistant") => true
          | _ => false) then
        (assistantWithCall previous call :: before).reverse
      else
        messages ++ [assistantWithCall (json% {"role":"assistant"}) call]

def appendPiece (messages : List Json) : Piece → List Json
  | .row value => messages ++ [value]
  | .assistantText content => messages ++ [Json.mkObj [
      ("role", .str "assistant"), ("content", content)]]
  | .assistantCall call => appendCall messages call

def decodeInto (decoder : Json) : List Json → List Json → Except String (List Json)
  | [], accumulator => .ok accumulator
  | wire :: rest, accumulator => do
      let part ← decodeItem decoder wire
      decodeInto decoder rest (appendPiece accumulator part)

def decodeHistory (decoder : Json) (wire : List Json) : Except String (List Json) :=
  decodeInto decoder wire []

-- The shared database column is a JSON array of canonical message rows. A
-- target request is built solely by interpreting the target JSON history rule.
def transcode (sourceDecoder targetHistory : Json) (wire : List Json) :
    Except String (List Json) := do
  let canonical ← decodeHistory sourceDecoder wire
  convertHistory targetHistory canonical

theorem transcode_from_canonical (sourceDecoder targetHistory : Json)
    (wire canonical : List Json)
    (h : decodeHistory sourceDecoder wire = .ok canonical) :
    transcode sourceDecoder targetHistory wire =
      convertHistory targetHistory canonical := by
  unfold transcode
  rw [h]
  rfl

-- Representation independence: any TWO successful inbound protocol decodings
-- into the SAME DB column yield the SAME outgoing history on EVERY target.
theorem equal_db_implies_equal_target (decoderA decoderB target : Json)
    (wireA wireB canonical : List Json)
    (ha : decodeHistory decoderA wireA = .ok canonical)
    (hb : decodeHistory decoderB wireB = .ok canonical) :
    transcode decoderA target wireA = transcode decoderB target wireB := by
  rw [transcode_from_canonical decoderA target wireA canonical ha]
  rw [transcode_from_canonical decoderB target wireB canonical hb]

-- A malformed/ambiguous source MUST NOT be silently treated as empty DB data.
theorem decoding_failure_propagates (decoder target : Json) (wire : List Json)
    (reason : String) (h : decodeHistory decoder wire = .error reason) :
    transcode decoder target wire = .error reason := by
  unfold transcode
  rw [h]
  rfl

end Experiment1.ProtocolHistoryRoundTrip
