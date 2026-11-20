import CompactionLifecycle

/-!
Concrete boundary fixtures. The general properties are established by the
kernel-checked theorems in `CompactionLifecycle`, not by these finite cases.
-/

namespace CompactionLifecycle.Tests

def earlierUser : Message := ⟨1, "user", "turn one"⟩
def earlierAssistant : Message := ⟨2, "assistant", "turn one reply"⟩
def activeUser : Message := ⟨3, "user", "turn two"⟩
def activeCall : Message := ⟨4, "tool_call", "execute"⟩
def activeResult : Message := ⟨5, "tool_result", "execution result"⟩
def laterResult : Message := ⟨6, "tool_result", "another result"⟩

def duringRequest : State :=
  { history := [.message earlierUser, .message earlierAssistant],
    current := [.message activeUser, .message activeCall, .message activeResult] }

-- Session entry: the first compaction has an empty current request.
#guard (compactAtSessionEntry duringRequest.history "first summary").current == []
#guard summarySourceIds (compactAtSessionEntry duringRequest.history "first summary").history ==
  some [1, 2]

-- Mid-request: a tool result is already in current when compaction happens.
#guard (compact duringRequest "history summary").current == duringRequest.current
#guard summarySourceIds (compact duringRequest "history summary").history == some [1, 2]
#guard originIds (effective (compact duringRequest "history summary")) == [1, 2, 3, 4, 5]

-- Further messages after compaction extend current without entering summary.
#guard (record (compact duringRequest "history summary") [laterResult]).current ==
  [.message activeUser, .message activeCall, .message activeResult, .message laterResult]
#guard summarySourceIds
  (compact (record (compact duringRequest "first") [laterResult]) "second").history ==
  some [1, 2]
#guard originIds (effective
  (compact (record (compact duringRequest "first") [laterResult]) "second")) ==
  [1, 2, 3, 4, 5, 6]

-- An exact checkpoint round trip preserves even an unfinished request.
#guard restore (checkpoint (compact duringRequest "summary")) ==
  compact duringRequest "summary"
#guard originIds (effective (restore (checkpoint (compact duringRequest "summary")))) ==
  [1, 2, 3, 4, 5]

-- The native event schema matches Session V2, including its special marker.
def nativeSnapshot : SessionCurrentEvent :=
  currentSnapshotEvent "loop-example" duringRequest.current

#guard nativeSnapshot.source == "sessions_v2"
#guard nativeSnapshot.«type» == "compaction_session_current"
#guard nativeSnapshot.data.version == 1
#guard nativeSnapshot.data.phase == "compaction"
#guard nativeSnapshot.data.special == true
#guard nativeSnapshot.data.loop_id == "loop-example"
#guard nativeSnapshot.data.messages == duringRequest.current

-- No successful model output means no compaction notification is published.
#guard emitIfModelOutput none "loop-example" duringRequest "summary" == []
#guard snapshotCount (emitIfModelOutput none "loop-example" duringRequest "summary") == 0
#guard snapshotCount
  (emitIfModelOutput (some .toolCall) "loop-example" duringRequest "summary") == 1

-- The data-phase request and response occur only after both ordered events.
#guard producerContinuationTrace "loop-example" duringRequest "summary" .textToken ==
  [ .summaryFinished "loop-example" (compact duringRequest "summary").history,
    .compactionSessionCurrent nativeSnapshot,
    .providerDataPhaseRequest "loop-example" (effective (compact duringRequest "summary")),
    .continuationResponse "loop-example" (effective (compact duringRequest "summary")) ]

#guard replayCompactionEvents
  (producerCompactionEvents "loop-example" duringRequest "summary" .textToken) ==
  some (compact duringRequest "summary")
#guard replayCompactionEvents
  [.summaryFinished "loop-example" (compact duringRequest "summary").history] == none
#guard replayCompactionEvents
  [.compactionSessionCurrent nativeSnapshot,
   .summaryFinished "loop-example" (compact duringRequest "summary").history] == none
#guard replayCompactionEvents
  [.summaryFinished "different-loop" (compact duringRequest "summary").history,
   .compactionSessionCurrent nativeSnapshot] == none

-- An explicit snapshot is sufficient to persist and replay the exact pending
-- tool call/result events; the consumer never guesses from earlier traffic.
#guard restoreFromEvents
  (producerCompactionEvents "loop-example" duringRequest "summary" .toolCall) ==
  some (compact duringRequest "summary")
#guard checkpointFromEvents
  (producerCompactionEvents "loop-example" duringRequest "summary" .toolCall) ==
  some (checkpoint (compact duringRequest "summary"))

-- On the following turn, the preceding request may be summarized because
-- finishTurn has transferred all its messages into completed history.
#guard summarySourceIds (compact (finishTurn duringRequest) "next session").history ==
  some [1, 2, 3, 4, 5]
#guard (finishTurn duringRequest).current == []

-- Regression for the observed false-positive compaction at the tool boundary:
-- provider exact usage 477400, locally estimated tool result 7724, and a
-- larger *historical estimate* of 696731 must NOT produce 704455/708740.
def inflatedPrior : ContextAccounting := ⟨696731, 0⟩
def exactAfterRequest : ContextAccounting := providerCompleted inflatedPrior 477400
def afterToolResult : ContextAccounting := appendLocalResult exactAfterRequest 7724
#guard contextTotal exactAfterRequest == 477400
#guard contextTotal afterToolResult == 485124
#guard contextShouldCompact afterToolResult 697600 == false
#guard contextShouldCompact (appendLocalResult afterToolResult 212477) 697600 == true
-- A further provider response replaces both previous exact usage and deltas.
#guard contextTotal (providerCompleted afterToolResult 490000) == 490000
-- The first Request of the following Session must reuse the last exact usage,
-- not re-add tool definitions and fixed prompt from the old context.
#guard contextTotal (reopenFromExact 26124 300) == 26424
#guard contextShouldCompact (reopenFromExact 477400 7724) 697600 == false

def thirdUser : Message := ⟨7, "user", "third turn"⟩
def thirdCall : Message := ⟨8, "tool_call", "call in third turn"⟩
def thirdResult : Message := ⟨9, "tool_result", "result in third turn"⟩
def fourthUser : Message := ⟨10, "user", "fourth turn"⟩

def nextTurns : List Turn :=
  [ ⟨[thirdUser, thirdCall, thirdResult], true, "compact after tools"⟩,
    ⟨[fourthUser], false, "unused summary"⟩ ]

-- Multiple complete turns and an intervening compaction keep the exact
-- ordered provenance of all the newly appended original message IDs.
#guard originIds (effective (runTurns (finishTurn duringRequest) nextTurns)) ==
  [1, 2, 3, 4, 5, 7, 8, 9, 10]
#guard (runTurns (finishTurn duringRequest) nextTurns).current == []

end CompactionLifecycle.Tests
