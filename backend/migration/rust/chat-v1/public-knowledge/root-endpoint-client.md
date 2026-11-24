# CHAT-P-ROOT-ENDPOINT — createRootEndpointClient (consolidated K002)
Source 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4; corrected source plugins/chat-workspace/scripts/root-endpoint-client.mjs:1–128. Scope only createRootEndpointClient. Parent P01 transport includes other public owners, not part of this replacement. Source of truth is corrected revision and fingerprints in ../p01a/source-lock-repair.json; historical K001 and C001 retained unchanged.

## Owner and source read map
- Client factory lines 1–65: URL/auth validation, HTTP dispatch and Result decoding. Lines 67–124: 19 public methods. Internal deterministic helpers only; no business-state owner, no native/DB direct access.
- Sole production factory caller plugins/chat-workspace/scripts/workspace-endpoint-cli.mjs:20–59,74–92,97–119. The client is passed to chat-conversation-views.mjs:8–240 for history/read states; caller manages Send/replay/seal, upload/snapshot storage, and SSE cursor. Stop at those caller contract boundaries, no reading unrelated implementation.
- Canonical error public contract package/error_contract/src/error.public.ts:1–end; package/error_contract/error.mjs is facade to generated implementation. Use this dependency in TS, not clone it. docs/ERROR_SCHEMA.md. RootEvent contract backend/src/root_api_wire.contract.ts:1–21. Root backend implementation external; don't port or bypass it.
- Production bundler plugins/chat-workspace/scripts/build-backend.mjs aliases error contract. Test bundle should compile pinned authored error public source using esbuild alias (or build pinned facade), not import a mutable parent node_modules copy.
- Public test hooks: optional transport function receives URL and fetch options, default fetch. Keep this hook for B. Rust target boundary is HTTP/stream, not JS function ABI. No TS runtime fallback at final cutover.

## KEEP contract
Factory synchronous: new URL(rawEndpoint); invalid parse => HHError chat/root_endpoint/protocol_error "Root endpoint URL is invalid", data[],causes[]. Allowed parsed URL: HTTP with hostname 127.0.0.1 or [::1], otherwise HTTPS (including HTTPS loopback requires token). No username,password, non-root pathname, query or fragment as seen by WHATWG URL; optional token strictly lowercase 64 hex string, required for nonlocal. Invalid policy => "Root requires a local loopback URL or authenticated HTTPS origin". No network on creation. Do not add DNS/localhost allowance or reject WHATWG-normalized literals based on raw string without explicit contract change. Authorization header iff token defined. Every call uses redirect:error.
JSON methods call JSON.stringify before transport for POST; length UTF-8 > 16 MiB rejects before dispatch with "Root request exceeds 16 MiB". GET no body; Accept application/json, POST content-type application/json iff body defined. JS non-serializable inputs can fail before transport; document Rust typed API limits separately, not add fake JSON semantics. Result requires exact own enumerable keys error,value (object not array/null); valid error recursively six fields and value null; non-2xx cannot be success. Invalid JSON => "Root response did not contain UTF-8 JSON" data [{status}]; invalid envelope => "Root returned an invalid Result" data [{status}]; valid error forwarded unchanged; return value including null. Do not tighten parser's UTF8 replacement behavior without proof. Use actual Response.json semantics in B.
Only GET /v1/conversations retries when transport throws an error whose cause chain (at most first five objects) contains ECONNRESET, ECONNREFUSED, EPIPE or UND_ERR_SOCKET; max 3 attempts; 100 then 200 ms sleep; never retry if aborted; abort during sleep normalizes signal.reason (or cause) and no next attempt. No retry HTTP error/status/JSON error or other path/method. normalize_error(cause,{source:"chat",operation:path}) preserves nested facts. Tool result retries at caller owner are NOT this client's generic retry. No hidden timeout.

|Public method|HTTP|Route|
|---|---|---|
|listConversations|GET|/v1/conversations|
|createConversation|POST|/v1/conversations|
|readHistory|POST|/v1/conversation/history|
|readSendStates|POST|/v1/session/states|
|renameConversation|POST|/v1/conversation/title|
|deleteConversation|POST|/v1/conversation/delete|
|send|POST|/v1/session/send|
|control|POST|/v1/session/control|
|enqueueInput|POST|/v1/session/input|
|transcript|POST|/v1/session/transcript|
|feedback|POST|/v1/session/feedback|
|terminalOutput|POST|/v1/conversation/terminal/output|
|terminalHistory|POST|/v1/conversation/terminal/history|
|toolProgress|POST|/v1/tool/progress|
|toolResult|POST|/v1/tool/result|
|uploadImage|POST|/v1/conversation/{encoded ID}/image|
|exportDatabase|GET|/v1/conversation/{encoded ID}/database|
|readImage|GET|/v1/conversation/{encoded ID}/image/{encoded image ID}|
|events|GET|/session-events|

All JSON POST input unchanged as serialized; pass signal unchanged. uploadImage raw body, duplex half, content-type application/octet-stream, readResult same. Path segments via encodeURIComponent. exportDatabase/readImage on non-ok first readResult; require body and exact application/vnd.sqlite3 or regex image/(png|jpeg|gif|webp) case-sensitive exact; invalid body cancel when available then throw path protocol error with exact original message. Return stream unchanged (readImage {body,mime}); no buffering/re-encoding.
events optional after/signal, Accept text/event-stream, Last-Event-ID iff after !== undefined. On non-ok try JSON and throw valid packet.error even if value shape otherwise not strict; else reject. Require ok/body and case-insensitive content-type /^text\\/event-stream(?:;|$)/; cancel invalid body ONLY if body exists and !body.locked (source:120–123; consumed non-OK response JSON may lock it) and "Root did not open the requested event stream" operation session_events data [{status}]. No SSE frame parse, auto-resume, event acknowledgement or Send lifecycle in this owner. Caller owns stream consumption/cancel.
## Transition ledger
T1 config->ready or rejection, no network; T2 ready->dispatch (POST UTF8 limit); T3 dispatch transport failure->bounded catalog retry/abort or HHError; T4 response->decode strict Result / forwarded error; T5 raw response->validate MIME, handoff stream or cancel; T6 events->stream handoff or error; T7 parallel independent calls share immutable endpoint/auth, no mutable Send or retry state across requests. Each transition traced to lines above. No native process/lock/persistence in scope; resources after successful stream handoff are caller-owned.
## Scope and architecture
KEEP: above API/wire/security/behavior. TRANSFER already separated: Root durable data and lifecycle, caller retries tool result and SSE reconnect. REMOVE: no identified local legacy path in this narrow client. Forbidden: direct Root DB/native accesses, automatic POST replay, remote HTTP, redirects, reverse control or forwarding to original implementation in replacement. No production route change. Rust should choose typed URL/HTTP stream, bounded JSON, nested errors and explicit cancel/retry; detailed error mapping must preserve real Rust OS cause, not invent JS stack. No speculative exact parity claim for Rust-specific errors until G5.
## Verification map
T1 auth validation; T2 all method routes and input/size/no-call; T3 transient nested cause/retry/abort and mutation one-call; T4 JSON/error envelope including bad status/extra keys/invalid nested error; T5 bytes/MIME/cancel/path escaping; T6 SSE header/cursor/error handling; T7 parallel request independence; I1 real loopback HTTP existing prepared Send test + substitution using unchanged caller-facing methods. Existing test candidates root-endpoint-connection-recovery.test.mjs, workspace-http-remote-auth.test.mjs, workspace-session-send-http.test.mjs. Additional held-out cases chosen independently by C. Historical corrected source replay 40/40, G3 C002 candidate 47/47 PASS; see evidence below. Parent Chat gates not certified. Full physical Chat startup and Root Rust integration are later cross-slice tests.


## Corrected-source evidence and ZERO POLLING
Source fix 6b47e41 guarded cancel against locked body; original C001 36/37 FAIL remains historical; corrected replay 40/40; independent C002 fresh baseline 7/7, candidate f95f7d7ff620b45b48066d74e179d9315d01f46a 47/47 PASS (11 public+29 old+6 new+1 unchanged view caller via loopback). ../p01a/g3-decision-c002.md and candidate/evidence.json SHA256 881057823636558b441db8ba114df52586ca227cff65096ac97e0c72e56d5557. No G4 yet. Historical G3 predates ZERO POLLING rule, preserve result; local owner static audit: only finite cause chain, explicit single-request catalog retries after actual socket failures bounded to 3, not status polling; no auto reconnect, no timer when idle, no repeated reads pending readiness, SSE caller await actual stream. Must prove zero periodic requests and no hidden HTTP library retry in target, do not infer entire graph no polling. Keep bounded causal error retry only, no probing not-ready. Other owner's tool result unbounded retry not inherited. Target design ../p01a/rust-design-draft.md. Use canonical error dependency, typed URL/HTTP, stream cancellation, exact operation map, no implicit proxy or fallback.

