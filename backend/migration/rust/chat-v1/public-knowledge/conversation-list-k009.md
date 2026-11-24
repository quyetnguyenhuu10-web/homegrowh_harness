# K009 — ListConversations (KEEP)

Status: restored source candidate, verification evidence in registry-k009.json.
Supersedes K008's missing physical conversation execution edge only.

## Owner and boundary

Native approves the actual advertised ListConversations direct call or
Execute child. Root correlates and forwards the canonical remote packet;
physical Chat executes it through createSessionToolExecutorOwner and
listAgentConversations. Root owns flat storage/catalog only; Chat owns the
repository link and active/pending Send state. No model/UI-selected sender,
repo, extension scope or arbitrary catalog access. Native's external-only
Execute batch constraint and sequential ordering remain.

Source anchors: package/tools/src/tool_groups/standard.json;
package/chat-workspace/src/backend/session_tool_executor.public.ts;
plugins/chat-workspace/scripts/workspace-backend-service.mjs (agentSource,
navigationCatalog, listAgentConversations, activeJob, pendingAdmissions);
package/sessions_v2/src/session/streaming_turn.cpp and
approve_tool.execute.support_public.cpp; docs/CONVERSATION_STANDARD_TOOLS.md.
Exact source fingerprints in K009 registry.

## Contract

Accept {} only. Validate the source against the original active tool request
and recheck after awaiting Root's flat catalog. Compose Root titles/IDs with
Chat's own repository links; require the caller itself in that catalog.
Return {currentConversationId,conversations:[{id,title,status}]} for existing
linked conversations in the same repository, including the caller. Exclude
other repositories, unlinked/deleting rows. Status active/idle is a snapshot of
Chat's Send/admission ownership, not UI tab state or proof of Native delivery.
Do not read SQLite directly from Chat, or give Root repository policy.

Retain original call, original tool_call_id and role tool. Raw JSON success;
failure status:error with value:null and original six-field error. No forged
or empty success if the source/canonical catalog is invalid. Preserve Native
model text, Tool Status DSL, caller row and list UI semantics.

## Rust target and verification

Implement using canonical Root catalog port plus Chat link and active
admission owner, no parallel registry or Node fallback. No polling: one
explicit catalog query with identity revalidation. Preserve error identity
and source cancellation. Root Rust must not stage opcode 17 for a
conversation-only call; mixed Extension* batches retain proper trusted
stage validation. Do not promote this into a Root public conversation tool.

Required tests: empty object only; reject forged source/repo fields, stale
source and missing caller; include self and same-project active/idle;
exclude foreign/unlinked/deleted; direct and Execute child identities;
Native result pairing, original HHError propagation, UI and model projection,
and real integrated native request with no polling.
