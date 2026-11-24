# Ownership / legacy removal manifest draft (CHAT-V1-O001)
Source d80794a49294935bea0d372989e49ffdb3ca5933. Source classification only; absence tests NOT RUN.
|Capability ID|Classification in Chat target|Owner and consumers / evidence|Negative or positive check|
|---|---|---|---|
|chat.http|KEEP|Chat independent process, Host and renderer; workspace-endpoint-cli.mjs:20–149, chat-host-model-http.mjs:12–101|P01 direct API works, unauthorized routes rejected|
|chat.repo.link|KEEP|Chat repo/navigation/permission local store, service createLinkedConversation/repo/permission; Root IDs separate|P03 create/delete compensation, permission races|
|chat.models|KEEP (ownership; internals TBD)|Chat Host model API + model catalog; service handleHostModels 1184ff; Host direct caller|P03 reserve/register/refresh/unregister active fence; no Root reverse registry|
|chat.send.executor|KEEP|Chat prepares lease/executor/policy, Root native Send; executorSend and onToolRequest|P04 identity, cancellation/replay, no duplicate execution|
|chat.projection|KEEP|Chat projection/views; Root history API + SSE -> presentation owner; renderer HTTP|P02/P05 no direct Root DB, stable row ID|
|chat.terminal|KEEP|Chat terminal_native_owner, worker, inbox/logs; Root output/history receipts; Native command process|P06 no ack before durable receipt, native control correlation|
|chat.undo|KEEP|Chat file changes owner/local files; native sandbox, file-change-ledger public|P07 no Root DB mutate, same-ID exclusion|
|chat.mcp.fonts|KEEP (boundary details TBD)|Chat local MCP/Font owners; public mcp-workspace contract|P08 explicit selection, font/path/auth|
|root.session|TRANSFER / already separate|Root owns native Session runtime/terminal seal/flat persistence; root-endpoint-client.mjs public routes|No Chat direct native Session loop, Root DB open, root backend launch/ownership|
|root.flat.conversations|TRANSFER / already separate|Root flat IDs/title/history/images/DB snapshots, Chat linked metadata|No copy of Root SQLite or flat authoritative ID store|
|host.authorization|TRANSFER / already separate|Host extension identity and authorized mounts; CONTRACT.md:738–758, direct loopback|No arbitrary renderer/vendor grant, no reverse Root -> Chat RPC|
|legacy.root.reverse.rpc|REMOVE from target|service.handle rejects host.authorize (1214ff), build-backend.mjs removes retired copies; old historical Root RPC paths must not be restored|negative registration/source/runtime scan; real caller direct|
|legacy.desktop.session.flow|UNKNOWN|internal/session package used for terminal inbox; historic Session public code may be used elsewhere, not direct proof of active Chat flow|Census actual import/call and external exports before removing anything|
|legacy.compat.presentation|UNKNOWN|presentation.public.ts:559–571 flush/flushOwner/recover no-op; service.handle routes remain; consumer census required|Do not blindly keep or remove; check consumers and old API tests|
|legacy.model.disk|UNKNOWN|legacy_model.public.ts reachable, current model validation used; old standalone fallback use needs source audit|Preserve real validation, not unused fallback automatically|

Forbidden target edges: renderer -> Root DB/native private/Chat filesystem; Root -> Chat reverse control/model registry; Chat -> Root private SQLite/Session implementation; Chat -> TS original service fallback; Native receipt -> fabricated terminal/Send completion; leaf -> leaf orchestration in isolated lib; duplicate owners for model, Send, row, permission or terminal lifecycle. Do not delete any production source now. Any consumer still requiring obsolete route must have explicit transition plan and removal condition before G6. No TRANSITION declared without evidence.

