# K008 — Chat Desktop dependency → Rust capability map

Scope: Desktop Chat backend entrypoint and terminal worker at 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4. This is a source survey, not a migration acceptance certificate. K007 remains immutable.

## Graph and disposition
- 87 runtime-source nodes, 237 static import edges, 50 additional nodes versus K007, zero static import cycles. 75 files contribute emitted bytes to the in-memory esbuild analysis.
- 27 additional explicit type-reference files, 194 type edges. Five external Node type references remain at the runtime boundary; these are not unresolved internal packages.
- 16 repository runtime specifiers resolve to 13 packages (including the desktop-protocol alias); 17 external specifiers (14 Node built-ins, three third-party). All resolved runtime source nodes have an indexed disposition and dossier reference.
- A static import is not proof that every exported function executes. Separate actual Chat call paths from unused exports, reexports and code owned by another application.

| Source package | Actual capability needed by Chat | Rust destination / disposition |
| --- | --- | --- |
| @hh/error-contract | HHError normalization and cause/data preservation | Shared Rust wire error, preserve exact six-field contract |
| @hh/desktop-protocol | Desktop request/event shape, encodeWire/decodeWire and validation | Shared wire definitions + Chat boundary validators; TS renderer stays |
| @hh/chat-client | Intervention queue; attachMcpReferences | Rust queue and pure attachment function; renderer Send owner stays outside |
| @hh/conversation-timeline | Window and text transcript projection | Rust presentation primitives; exclude unused createConversationTimeline |
| @hh/parse-token | Streaming token DSL | Rust deterministic parser, same canonical token.json |
| @hh/tool-status | Tool parser, lifecycle, retry and JSON failure | Rust interpreter/reducers; canonical tool_status.json |
| @hh/session-runtime-v2 | map_static_config, list_models, get_active_model | Rust Chat configuration/model catalog only; keep session runtime under Root ownership |
| @hh/desktop-session | Terminal delta inbox, worker and shared leaf | Rust event-driven inbox; exclude legacy createSessionApi |
| @hh/message-hub | Client/channel/role boundaries, framing and receipts | Shared Rust IPC adapter, retain protocol; Native server polling must be repaired |
| @hh/mcp-workspace | Manager, catalog/store, validation and peer adapter | Rust Chat owner; Native MCP connection/tool execution remains external peer |
| @hh/native-file-lock | Native lock command/client contract | Rust adapter to actual native lock authority |
| @hh/file-change-ledger | Register/settle per-file receipt, inverse planner | Rust deterministic ledger; Native edit performs real match/replace |
| @hh/tool-presentation-dispatcher | Tool lifecycle-to-presentation dispatch | Rust presentation owner using real incoming events |

The exact module/symbol boundaries, source fingerprints, data pins, runtime/external specifier records and individual dossier locations are in dependency-replacement-index-k008.json. Do not infer behavioral reachability solely from esbuild output.

## Proposed migration layers
1. Shared error/wire, exact JSON/CBOR distinctions, canonical data/schema loading, OS and cryptographic primitives. Select Rust libraries only after checking actual required API behavior; no implementation contract is implied by a similar crate name.
2. Pure token/tool parser, lifecycle/retry, transcript/window, attachment, intervention, file ledger and inverse planning; model/config functions used by Chat. Preserve deterministic state transitions and structured errors.
3. Native adapters: Message Hub, MCP peer, terminal inbox, file lock, Native edit and session tool executor. Retain genuine Native authority and receipts. Resolve polling and terminal shutdown frontier BEFORE declaring this layer complete.
4. The 33 Chat Public owners consume the preceding capabilities through explicit ports. Root Endpoint Client retains HTTP boundary. Do not import Root-owned storage/session logic into Chat.
5. Desktop integration: preserve wire compatibility with the TS renderer and Native/Root peers. Verify actual closure without JS business-logic fallback.

## Shared Rust candidates, not approved dependencies
Root Rust worktree revision f4c30b8b15cf60d3ed3b7027ff9a8ea438fd9e54 has error.rs, native_ipc.rs and native_cbor.rs as candidates for extracting/reusing protocol-neutral primitives. Review source/contract first, place shared code under an independent shared owner; do not import the Root application crate into Chat. Root static_config.rs is Root-owned startup location configuration, not a replacement for Chat model selection. Root terminal_inbox.rs persistence is Root-owned, not a Chat database API.

## Native and configuration boundaries
The seven mapped roles are Message Hub client/server, MCP runtime, file lock, edit_file, session tool executor, terminal runtime. Actual role entrypoints are pinned in the index. Retained C++ and configured tool processes remain external; no claim that the entire tool ecosystem is Node-free merely because the Chat process stops loading Node. No JS subprocess sidecar for Chat business logic. Native implementation and dynamic configured tool closure are not exhaustively surveyed.

Canonical source data and schema assets remain authoritative. Keep their format and load paths; do not hardcode alternative Rust tables. Wire distinction: MCP peer encodeWire/decodeWire uses UTF-8 JSON with explicit byte tagging and decimal BigInt strings; terminal command transport uses CBOR; Hub carries opaque framed bytes. This corrects the K007 MCP-peer CBOR characterization.

## Acceptance status
Source map only. No new behavioral tests, Rust implementation, or G2/G3 reruns; prior historical evidence is unchanged. Remaining requirements include resolving ZERO POLLING findings, runtime ownership/receipt proofs, full Native/OS and configured dynamic-tool paths, actual parity testing and integration. See zero-polling-dependencies-k008.md.
