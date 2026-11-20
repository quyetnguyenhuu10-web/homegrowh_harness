# Native model-response acceptance boundary

The native `sessions_v2.request_start` EventPort event identifies a **request
attempt**, not a model-accepted user turn. An HTTP connection, status 200,
`response.created`, `response.in_progress`, empty delta, `[DONE]` or EOF
alone cannot commit a user message. An HTTP 401/403, connection failure,
protocol failure, or any other failure **before output evidence** remains an
unaccepted Send.

For a normal response request, `package/sessions_v2/src/request/turn.cpp`
holds incoming provider SSE fragments in request-local RAM until it receives:

* a nonempty content/reasoning text fragment using the selected protocol DSL;
* a meaningful Chat Completions tool-call fragment; or
* a completed Responses assistant text/tool-call output (including completed
  image-generation tool output for models that do not stream text).

At that point native Session V2 emits `sessions_v2.model_response_started`,
with `turn_id`, `loop_id`, and `proof = token_or_tool_call`, **before**
forwarding the buffered provider fragments in their original order. It then
streams later fragments normally. Only the first proof for each Request is
emitted. If the response fails or ends without proof, buffered provider data
are discarded; a native `request_failed` still carries the structured
failure. Compaction summary provider events are likewise deferred until proof
from the subsequent actual response Request.

Host records proof before fallible event projection. If Send fails without any
native proof, its user event is marked
`user_message_failed = true, user_message_failure_stage = before_request`
**before the durable EOF checkpoint**. Live UI retracts the user row, and the
composer recovery owner restores text and uploaded-image metadata. Warm and
cold history readers omit the explicitly failed user event. After any model
proof, later failures retain the entire user turn to preserve cache prefix.

No HTTP error-code list controls rollback: the rule applies to all failures
that occur before the model's native response proof. If the stream is aborted
without output, no model acceptance is fabricated from a success status.

Regression coverage: `sessions_v2_turn_snapshot_test`,
`package/chat-workspace/tests/model-response-proof.test.ts` and
`history-recovery.test.ts`.
