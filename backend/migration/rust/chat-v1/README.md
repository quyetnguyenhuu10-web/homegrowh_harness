# Chat Desktop Backend → Rust — core knowledge v1 (working draft)
Record CHAT-V1-K001; source d80794a49294935bea0d372989e49ffdb3ca5933, branch rust-chat/knowledge-v1. Worktree D:/homegrowh_harness/.local/worktrees/chat-rust-migration. This dossier is G0/G1 preparation, not a release, not a frozen G2/G3 package and not authorization to alter production. Status UNVERIFIED. Follow skill/public-contract-migration/SKILL.md; no Root G2/G3 reuse without fingerprints.

## Scope and decisive architecture
Actual Desktop Chat service is a separate Node process: Host descriptor -> workspace-backend-cli.mjs -> workspace-endpoint-cli.mjs -> workspace-backend-service.mjs. Host calls Chat directly, renderer calls Chat HTTP/SSE, Chat calls independent Root HTTP/SSE and native tools/terminal/MCP. Web/mobile/CLI TUI and Root implementation are separate owners, excluded. UI remains TS/React; shared DesktopRequest/HostEvent and Root wire stay compatible. Root Rust worktree is untouched. Count by production reachability, not directory: dependency_manifest.json is an executable static import inventory (37 local source nodes; 147 edges; 29 external specifiers incl. 15 @hh; 0 local cycles; 17 slice roots); it excludes transitive bare-package implementations and cannot certify dynamic calls or owner correctness. Not 50 files to translate 1:1. Native sidecars remain external boundary unless explicitly scoped.

## Most important invariants
1. Root owns flat ID/title, native Session lifecycle, durable EventPort/history/SQLite seal. Chat owns repository links, model choices/catalog, permissions, tool executor, presentation/view window, terminal inbox and local state. Host owns extension registration and privileged invocation; UI owns display/interaction only. Use actual split source (not historical in-process docs).
2. Separate admission, transport receipt, native EOF, durable seal, terminal output ACK. Accepted/uncertain Send leases release on ordered Root terminal proof, not HTTP accepted/renderer disconnect; definitive rejection has a separate release path. EOF publishes duration using native timestamps; only seal finalizes copy/feedback. Cancel is distinct matching native control; no forged completion.
3. Use stable correlation identities: conversationId, viewId, Send/input ID, native turn/stream/call IDs, terminal/command, request/receipt/cursor. Never change IDs, append duplicate, convert uint64 through floating point, or fabricate time. Raw CBOR/bytes require exact preservation where native contract requires.
4. Projection consumes original events + Tool Status/Token DSL. No replay of native tool or provider request to reconstruct UI. Renderer window can trim without mutating domain data; live projection must not be overwritten by stale history.
5. Acknowledgements follow causality: terminal lane receives -> display -> Root persists -> inbox ACK; errors do not ACK. Tool request replay must not execute again; generic HTTP retries only the Root catalog GET; the tool owner separately retries an immutable result (250 ms) until ACK or owner closure, without tool re-execution. No generic POST replay.
6. HHError exact six fields + nested causes; forward unchanged or add context wrapping full cause. Preserve OS/API errors and cleanup failure, do not synthesize success.
7. Local storage and permission boundaries stay Chat-owned. Root history access via public HTTP, no opening its private SQLite/files. Native sandbox remains authority; validate linked conversation and effective policy before operations; do not port duplicate legacy flow.

## Slice index (preliminary)
|ID|Public roots/operations|Primary knowledge|
|---|---|---|
|P01|runWorkspaceBackendService/runEndpointWorkspace, createChatRendererHttp/openChatHostModelHttp/createRootEndpointClient|knowledge/transport-events.md|
|P02|createChatConversationViews, request/onEvent|knowledge/transport-events.md|
|P03|createWorkspaceBackendService bootstrap/close, repo/model/permission/navigation/host model commands|knowledge/repository-models.md|
|P04|executorSend, tool dispatch/approval, control, drafts, completeSend|knowledge/send-tools.md|
|P05|createWorkspacePresentationOwner/createDisplayProjectionOwner|knowledge/transport-events.md|
|P06|createChatTerminalDeltaPump/runChatTerminalCommand, worker/Hub|knowledge/transport-events.md|
|P07|createChatFileChangesOwner, Undo|knowledge/transport-events.md|
|P08|Chat-local MCP, fonts, native file lock and dependency public contracts|research in P03/P04; additional boundary dossiers required|

See dependency_manifest.json for hashed file nodes/closure, external package manifest candidates and edges. See ownership-manifest.md, baseline-plan.md. These documents are mutable drafts until locked and independently verified.

## Baseline and integration constraints
- Source revision is committed HEAD, clean isolated baseline at creation. Original branch feat/execute-call-reason contains uncommitted work (do not stash/reset/overwrite): workspace-backend-service.mjs and desktop_protocol contract/public have active appearance sync changes. Specifically new get_ui_preferences plus full ui_preferences_changed snapshot with compatible old webKeywordColor; excludes these changes from committed baseline. Before formal freeze or Rust parity, reconcile once that change is committed; rehash affected P01/P02/P03/P05 and test appearance across isolated renderers. No PASS can transfer across changed source automatically.
- Node v24.19.0, esbuild 0.28.2 observed; use separate app data/SQLite, pipes, ports and native processes for any executable test. Dependency install/build permitted; do not point a baseline test at user's production app, active Root worktree, or real conversations.
- Gate state: G0 scope/graph drafted, executable baseline not yet verified => BLOCKED; G1 source knowledge drafted, critical closure unknowns => BLOCKED; G2 NOT RUN; G3 NOT RUN; G4–G6 NOT RUN. No claim Rust-ready under skill until G3 or explicit user waiver. Do not reopen Root's prior gates. A prepares branch/worktree and frozen Test Request, B and C fresh independent roles. Baseline/held-out must be separate; no expected edits to rescue implementation.

## Target shape proposal (not implementation)
A small independently executable Rust service with public process/HTTP facade, explicit root client, workspace/domain state owner, per-Send executor/lease actor, event projection owner, per-conversation terminal lane and persistence owners. Separate contracts from implementation, deterministic primitives as leaves, no leaf-to-leaf orchestration, no public-to-public within isolated library; top-level composition coordinates. Tokio/HTTP/serde/SQLite/CBOR choice after baseline confirms protocol and compatibility; no requirement to copy Node class topology, no old TS process fallback. Keep source/UI/Native unchanged during replacement, verify caller startup/ready/shutdown packaging at cutover.


## Source diagnostics (not independent G2 evidence)
- navigation-diagnostic.log: existing catalog test, exit 1 (1 pass, 1 fail); missing expected exception for unmatched Root/Chat IDs at test line 31. Current source filters unmatched entries; the historical expectation must be reconciled against the intended public contract before freezing. No test/source edits.
- Suspected argument-order mismatch: workspace-backend-service.mjs:627/634 versus policy readActiveRepository(conversationId, operation). Source finding only; runtime effect unverified.

