/-!
# Kernel-level round trip for the common DB message column

A minimal, typed semantics of canonical DB messages and two protocol *families*.
The generic engine depends on protocol kind, not vendor name. The JSON DSL
implementation and on-disk protocol rules are related through the companion
ProtocolHistoryRoundTrip fixture; a refinement theorem linking this typed
semantics to the current C++ implementation is not claimed.

Important supported subset: the assistant content exists for every assistant
row, even when empty. This makes adjacent assistant-message boundaries visible
in the Responses item sequence. Raw opaque reasoning, multimodal content and
missing server-side group boundaries are outside this typed round-trip proof.
-/

namespace Experiment1.CanonicalHistoryCodec

structure Call where
  id : String
  name : String
  arguments : String
  deriving DecidableEq, Repr

-- One normalized DB column is a list of rows in a common schema.
inductive Row where
  | user (content : String)
  | assistant (content : String) (calls : List Call)
  | tool (callId content : String)
  deriving DecidableEq, Repr

inductive ChatItem where
  | user (content : String)
  | assistant (content : String) (calls : List Call)
  | tool (callId content : String)
  deriving DecidableEq, Repr

inductive ResponsesItem where
  | user (content : String)
  | assistantText (content : String)
  | functionCall (call : Call)
  | toolOutput (callId content : String)
  deriving DecidableEq, Repr

def encodeChat : List Row → List ChatItem
  | [] => []
  | .user content :: rest => .user content :: encodeChat rest
  | .assistant content calls :: rest => .assistant content calls :: encodeChat rest
  | .tool id content :: rest => .tool id content :: encodeChat rest

def decodeChat : List ChatItem → List Row
  | [] => []
  | .user content :: rest => .user content :: decodeChat rest
  | .assistant content calls :: rest => .assistant content calls :: decodeChat rest
  | .tool id content :: rest => .tool id content :: decodeChat rest

theorem decodeChat_encodeChat (history : List Row) :
    decodeChat (encodeChat history) = history := by
  induction history with
  | nil => rfl
  | cons row rest ih =>
      cases row <;> simp [encodeChat, decodeChat, ih]

def encodeResponses : List Row → List ResponsesItem
  | [] => []
  | .user content :: rest => .user content :: encodeResponses rest
  | .assistant content calls :: rest =>
      .assistantText content :: calls.map .functionCall ++ encodeResponses rest
  | .tool id content :: rest => .toolOutput id content :: encodeResponses rest

-- Decode the maximal contiguous group of function_call items after one
-- assistantText. Starting a new text item opens the next assistant row.
def takeCalls : List ResponsesItem → List Call × List ResponsesItem
  | .functionCall call :: rest =>
      let (calls, remainder) := takeCalls rest
      (call :: calls, remainder)
  | rest => ([], rest)

theorem takeCalls_remainder_le (items : List ResponsesItem) :
    (takeCalls items).2.length ≤ items.length := by
  induction items with
  | nil => simp [takeCalls]
  | cons item rest ih =>
      cases item with
      | functionCall call =>
          simpa [takeCalls] using
            (Nat.le_trans ih (Nat.le_succ rest.length))
      | user content => simp [takeCalls]
      | assistantText content => simp [takeCalls]
      | toolOutput id content => simp [takeCalls]

def decodeResponses : List ResponsesItem → Option (List Row)
  | [] => some []
  | .user content :: rest =>
      (decodeResponses rest).map (.user content :: ·)
  | .assistantText content :: rest =>
      let extracted := takeCalls rest
      (decodeResponses extracted.2).map (.assistant content extracted.1 :: ·)
  | .toolOutput id content :: rest =>
      (decodeResponses rest).map (.tool id content :: ·)
  | .functionCall _ :: _ => none
termination_by items => items.length
decreasing_by
  all_goals simp_wf
  exact Nat.lt_succ_of_le (takeCalls_remainder_le rest)

theorem takeCalls_map_append (calls : List Call) (rest : List ResponsesItem)
    (hstop : takeCalls rest = ([], rest)) :
    takeCalls (calls.map .functionCall ++ rest) = (calls, rest) := by
  induction calls with
  | nil => simpa using hstop
  | cons call tail ih =>
      simp [takeCalls, ih]

theorem takeCalls_encodeResponses (history : List Row) :
    takeCalls (encodeResponses history) = ([], encodeResponses history) := by
  cases history with
  | nil => rfl
  | cons row rest =>
      cases row <;> rfl

-- The principal unconditional theorem: every canonical DB history in the
-- typed text/tool subset survives ANY number of tool calls and tool results.
theorem decodeResponses_encodeResponses (history : List Row) :
    decodeResponses (encodeResponses history) = some history := by
  induction history with
  | nil => simp [encodeResponses, decodeResponses]
  | cons row rest ih =>
      cases row with
      | user content =>
          simp [encodeResponses, decodeResponses, ih]
      | assistant content calls =>
          simp [encodeResponses, decodeResponses,
            takeCalls_map_append calls (encodeResponses rest)
              (takeCalls_encodeResponses rest), ih]
      | tool id content =>
          simp [encodeResponses, decodeResponses, ih]

inductive Format where
  | chat
  | responses
  deriving DecidableEq, Repr

inductive WireHistory where
  | chat (items : List ChatItem)
  | responses (items : List ResponsesItem)
  deriving DecidableEq, Repr

def encode : Format → List Row → WireHistory
  | .chat, history => .chat (encodeChat history)
  | .responses, history => .responses (encodeResponses history)

def decode : Format → WireHistory → Option (List Row)
  | .chat, .chat items => some (decodeChat items)
  | .responses, .responses items => decodeResponses items
  | _, _ => none

-- Protocol selection never alters the canonical DB representation.
theorem decode_encode (format : Format) (history : List Row) :
    decode format (encode format history) = some history := by
  cases format with
  | chat => simp [decode, encode, decodeChat_encodeChat]
  | responses => simp [decode, encode, decodeResponses_encodeResponses]

def transcode (source target : Format) (wire : WireHistory) :
    Option WireHistory :=
  (decode source wire).map (encode target)

-- Arbitrary cross-endpoint history migration, including arbitrarily long
-- histories and arbitrary-size tool-call lists, proved by the Lean kernel.
theorem transcode_encode (source target : Format) (history : List Row) :
    transcode source target (encode source history) =
      some (encode target history) := by
  simp [transcode, decode_encode]

theorem wrong_protocol_rejected (history : List Row) :
    decode .chat (encode .responses history) = none := by
  rfl

theorem orphan_call_rejected (call : Call) :
    decodeResponses [.functionCall call] = none := by
  simp [decodeResponses]

end Experiment1.CanonicalHistoryCodec
