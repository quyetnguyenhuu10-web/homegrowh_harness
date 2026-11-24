# K009 — SendMessage (KEEP)

Status: restored source candidate, verification evidence in registry-k009.json.
This is a post-K008 delta, not a change to its pinned baseline.

## Owner and actual callers

Physical Desktop Chat owns delivery. Native selects the approved direct
tool or Execute child and emits the canonical remote request. Root correlates
and forwards the packet via its existing broker. Chat's
createSessionToolExecutorOwner validates the route and dispatches SendMessage
to the local workspace service. Root must not independently create a message,
select a repository/model, manage a Chat permission, or stage a conversation
outcome. Legacy explicit staged callers are not a second physical Desktop path.

Source anchors in the source-repair tree (fingerprints in K009 registry):
- package/tools/src/tool_groups/standard.json — SendMessage schema.
- package/chat-workspace/src/backend/session_tool_executor.public.ts — correlated
  packet validation, canonical argument parsing, deterministic input ID, ordered
  per-target calls, actual result serialization and resident duplicate ownership.
- plugins/chat-workspace/scripts/workspace-backend-service.mjs — agentSource,
  sendAgentMessage, submitAgentDraft, executorSend, releaseOnTerminal, admission,
  delete and composer-selection fences.
- package/sessions_v2/src/session/streaming_turn.cpp and
  approve_tool.execute.support_public.cpp — optional legacy stage, normal remote
  dispatch of approved conversation tools.
- docs/CONVERSATION_STANDARD_TOOLS.md — historical behavioral contract.

## Input, authority and identity

Accept a JSON object containing text and exactly one of conversationId or
conversationIds (1..64 unique strings). Reject unknown keys, whitespace-only
text, NUL, oversize UTF-8, invalid/unsafe target IDs. Validate the complete
source-prefixed text against 65536 UTF-8 bytes before creating a target.
Sender is the canonical conversationId/sendId/turnId/toolIndex/toolCallId of
the active tool request. No user-supplied sender/repository/role fields. Recheck
source ownership after asynchronous boundaries; honor cancellation and deletion.

New physical Desktop IDs are wire-safe:
tool-send- + lowercase hex SHA256(JSON.stringify([conversationId, sendId,
turnId, toolIndex, canonicalToolCallId, "", target])).
Turn/index are canonical decimal strings, child identity is Native's canonical
child ID. Preserve this byte-level tuple serialization when replacing with Rust;
do not hash a Rust debug representation or change the identity on retry.
Historical colon-prefixed IDs remain compatible for read/Undo, but current
Root admission rejects colons. No widening of Root ID validators.

The message content is exactly:

    id hội thoại: <verified source conversation ID>
    role: agent

    <original text>

The provider role is still user. Preserve the same text across ordinary Send,
intervention, queued next Send and history. Do not double-prefix, truncate or
reinterpret the agent label as authority.

## Lifecycle

Existing target must belong to sender's actual repository (path equivalence,
not current UI selection). Reject cross-repository, deleted or Undo-active
targets. For missing safe ID or new, create/link via existing Chat owner and
Root flat creation, with target reservations preventing competing admission.
Inherit the sender's validated active Send model and reasoning for a new target,
not mutable Composer state. Save selection before first Send. Never copy
sender filesystem/network/loopback grants. An existing idle target uses its
own validated Composer selection; do not invent a selection if it is absent.

An active target uses the existing Intervention Queue and correlated
root.session.input. Confirm only the actual native input receipt for the
original ID. queued/duplicate with valid depth is admission, not proof of
inclusion or processing. Native inclusion event commits the draft. During
successful terminal handoff use the existing next-send mechanism; retain
queued ownership until real admission. No independent mailbox or scheduler.
On ambiguous input or Send ACK, do not execute again or create another Send.
Definitive failure is distinct from ambiguous transport loss.

Concurrent admission is fenced per conversation, exact in-flight Send
fingerprints may be joined, other IDs conflict. Preserve target cancellation,
deletion and Undo fences; release only on existing terminal/cleanup events.
Never await a target's model reply to complete an agent tool request.

## Result and projection

Single target returns actual {accepted:true,inputId,conversationId,delivery}
receipt for send/intervention/next_send. Multi-target returns {deliveries}
with one ordered {conversationId,value,error} per requested target, retaining
partial successes and six-field HHError failures. Do not roll back another
target's successful admission. Preserve original native call and role tool
result with original tool_call_id. Successful content is raw JSON;
failure content is {status:"error",value:null,error:HHError}. The explicit
null branch prevents Tool Status from treating an error object as success.
Native Execute child record and provider parent identity remain distinct.

Admission is not delivery proof, read proof, processing proof or reply proof.
Keep existing SendMessage Tool Status DSL and UI presentation, including
failure/partial-failure and escaped text expansion.

## Rust target and tests

Keep Chat business orchestration in Rust Chat. Root must route the canonical
native request, not run old callbacks or generate opcode 17 conversation
results. Maintain canonical remote result correlation and original error data.
Use real wake/receipt/inclusion/terminal events and cancellable blocking
operations; no new timer loop or synthetic receipt. K008's pre-existing
tool-result POST retry remains a migration blocker; replace with explicit
ACK/replay protocol, not by dropping an uncertain result.

Required: direct and Execute approved routing, unchanged call identity,
single and multi-target, existing idle/active/new/missing IDs, same-repo and
cross-repo, validated source header/UTF8 bound, model/reasoning inheritance,
no permission inheritance, simultaneous admissions, next-send completion,
cancel/delete/Undo, malformed args, duplicate/stale request, definitive vs
ambiguous ACK, original error causes, no automatic retry, UI error projection,
actual persisted inclusion and Native/Root/Chat integration.
Historical tests are not current proof; see K009 registry.
