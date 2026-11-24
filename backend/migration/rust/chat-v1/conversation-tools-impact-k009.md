# K009 — conversation tool restoration / migration impact

Source baseline: ed4190677a5e5e9d3db0b2af3f2229fad3f4b9fe, isolated
fix/chat-conversation-tools repair. K008 baseline and hashes remain historical.

KEEP: SendMessage and ListConversations, canonical schemas in standard.json,
existing Tool Status/UI projections, Root HTTP/SSE port and Native correlated
remote executor wire, Chat ownership of same-repository scope, model selection,
permissions, intervention/admission and closure. Two individually documented
capabilities: public-knowledge/conversation-send-message-k009.md and
public-knowledge/conversation-list-k009.md.

Root-to-Chat runtime edge: Native tool request -> Root broker -> Chat executor ->
local Chat conversation owner -> original result -> Root -> Native.
Chat may use Root's existing flat catalog/create/send/input ports; this is a
runtime interaction graph, not a new source import or new Root business owner.
The actual prepared Root TS path approves the calls without staging opcode 17.
Native keeps the mandatory stage only for Extension* operations, validates
correlated legacy stage where explicitly supplied, and preserves external-only
batch restrictions. Mixed trusted batches must validate all staged extension
records before starting conversation side effects.

REMOVE from physical Rust target: old combined Host callbacks for delivery and
listing; Root-side conversation policy and staged fabricated dependency errors;
Node business-logic fallback; polling-based tool-result retry. Legacy consumers
outside physical Desktop scope are not silently removed. No widening of Root
ID validation: new deterministic tool-send- IDs are wire-safe; historical colon
IDs retain read/Undo compatibility.

Reverse impact: session_tool_executor / workspace-backend-service / existing
intervention queue and composer selection / admission and terminal release /
Root broker and session control / Native approve, Execute child and result
projection / Tool Status and display / history and Undo identity. K008 records
for these owners are historical and require delta review before a new G4/G5
parity claim. Do not silently change frozen P01A or G2/G3 evidence.

Rust Root integration follow-up: at inspected root-rust-integration revision
6c7a27d, tool_policy.rs is_external_call and coordinator.rs still select opcode
17 for SendMessage/ListConversations. Remove conversation-only stage
classification and preserve ordinary_tool sequential exclusion. Mixed
Extension* batches retain real extension stage requirements; do not stage
invented conversation results. The integration tree contains unrelated dirty
work; it was inspected read-only, not overwritten by this source repair.

UNKNOWN: user requested three conversation tools. Git history of
package/tools/src/tool_groups/standard.json (c4c76fa/e07b446 and older
a185291/2ea3534/0a9bf31) and docs/CONVERSATION_STANDARD_TOOLS.md establish only
SendMessage and ListConversations. No third name/schema was verified.
Do not guess, generate a placeholder, silently delete, or claim three restored.
Third tool remains blocked until its identity/contract is established.

ZERO POLLING: restoration adds no timer-driven state checks. Existing K008
polling blockers remain, including ambiguous Root tool-result POST retry.
Require explicit event/replay + acknowledgement protocol; removing the retry
alone could lose an unacknowledged result and strand the Session. Keep this
debt explicit, not a Rust parity requirement.

Verification: focused source repair, not migration G2/G3/G4; actual results
and source hashes in registry-k009.json. No deployment certification.
