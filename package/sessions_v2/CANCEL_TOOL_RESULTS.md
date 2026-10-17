# Session V2: cancel with unfinished tool calls

The provider may already have streamed a function call with a real call_id
while its tool result has not yet arrived. Persisting that partial history
makes the next Responses request invalid (No tool output found for function call).

Session V2 exposes finalize_cancelled_tool_results(Session&), called after
requesting cancellation and before closing the Session. The native runtime
invokes it from the serialized cancel command, after active tool execution
has been interrupted. The operation:

1. Stops and joins the provider stream and the active tool worker.
2. Collects only unfinished calls with an actual provider-assigned ID and a
   function name; synthetic snapshot-* identifiers are never used.
3. Asks ToolCallHandler::unfinished(call) to construct and emit the ordinary
   tool_call and tool_result events, with the same tool_call_id.
4. Uses the normal Tool Runtime-shaped envelope and HHError:
   ok=false, value=null, error.type=cancelled,
   error.message=Chưa có kết quả.
5. Skips IDs for which a tool result was already emitted. Repeated
   finalization is idempotent and does not re-execute the tool.

The DB observes the usual tool_result event. The existing projection and
model history DSL convert content and tool_call_id into Responses
function_call_output or Chat Completions role=tool without a special
provider-specific branch. The result must not imply successful execution.

Calls without a real provider ID cannot be synthesized, because fabricating
an ID would not match the provider's function call.

Regression tests:

    ctest --test-dir build -C Debug -R "sessions_v2_cancel_"

The first checks the tool event stream and Responses DSL; the second interrupts
a live mock provider stream after emitting a function call and verifies that
cancel produces exactly one correlated result.
