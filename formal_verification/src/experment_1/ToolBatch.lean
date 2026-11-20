import Init

/-!
# Provider-neutral tool-result barrier

The provider DSL supplies canonical call IDs. The orchestration layer cannot
issue the next provider Request until every canonical call ID has a matching
result ID. Result completion order is irrelevant to the predicate.

This proves the *abstract barrier*, not a refinement theorem about C++ thread
scheduling, native IPC or individual tool executions.
-/

namespace Experiment1.ToolBatch

def canContinue (callIds resultIds : List String) : Prop :=
  ∀ id ∈ callIds, id ∈ resultIds

theorem missing_result_blocks_continue (callIds resultIds : List String)
    (id : String) (present : id ∈ callIds)
    (missing : id ∉ resultIds) :
    ¬ canContinue callIds resultIds := by
  intro done
  exact missing (done id present)

theorem every_call_has_a_result (callIds : List String) :
    canContinue callIds callIds := by
  intro id present
  exact present

theorem appended_result_cannot_break_barrier (calls results : List String)
    (id : String) (ready : canContinue calls results) :
    canContinue calls (results ++ [id]) := by
  intro call present
  exact List.mem_append.mpr (Or.inl (ready call present))

end Experiment1.ToolBatch
