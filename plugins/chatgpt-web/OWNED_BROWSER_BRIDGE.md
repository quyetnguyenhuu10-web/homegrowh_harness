# Homegrowh-owned ChatGPT Browser Bridge

This is the independent replacement for the Chat On Steroids browser transport.
No COS Control API, COS extension, COS browser profile, COS process or COS tunnel
client is used by the **owned** start path. The previous COS implementation is
kept in the repository as a separate legacy option until migration is complete.

## Data flow

```text
Harness Session V2 (unchanged)
  → localhost 20132 /v1/responses (existing Responses DSL)
  → owned web control (localhost 20133; full-text, acknowledgements, journal)
  → Homegrowh Web Bridge Chrome extension (ChatGPT page DOM)
  → ChatGPT Web page
  → full-text snapshot + monotonic revision + final receipt
  → owned control journal → Responses adapter → buffered SSE → Session V2

Native ChatGPT MCP app:
  → user-owned HTTPS reverse proxy → localhost 20135 /mcp/<secret>
  → owned MCP Streamable HTTP → localhost 20132 /_hh/mcp/call
  → native Responses function_call → Session V2 tool executor
  → function_call_output → ChatGPT MCP result
```

For tool calls that take a long time, the independent HTTP MCP server supports
Streamable HTTP SSE when the client advertises `Accept: text/event-stream`.
It sends transport-only comment heartbeats (default every 10 seconds) and one
actual JSON-RPC result after Session V2 finishes. Older clients that advertise
only JSON continue to receive one ordinary JSON response. This mitigates
**idle** connection timeouts, but cannot override a remote service's absolute
tool-call limit.

The legacy tunnel's `mcp-stdio.mjs` also sends standard MCP
`notifications/progress` while a tool is pending **if** the MCP caller
supplies `_meta.progressToken`. Without that token, no unsolicited progress
messages are sent. Neither transport invents a completed tool result or
changes Session V2's own cancellation and sandbox decisions. Restart the
corresponding Node bridge process to load these changes.

### Long-running MCP calls without changing Session V2

An MCP client or tunnel can enforce a shorter absolute request deadline than
the native terminal's five-minute `pty=false` completion wait. The MCP handler
therefore returns a **running receipt** after 60 seconds if the original
Session V2 result is still pending. This is **not** a completed tool result:
it contains a `pending_id` and tells ChatGPT to call the already-exposed
`harness_call` with the **same** `turn_token`, `tool_name="__await__"`, and
`arguments={"pending_id":"..."}`. Each wait lasts at most another 60 seconds.
Only the original tool execution continues in Session V2. Identical retries
join the active execution rather than launching another Shell/Terminal action;
completed results remain available for repeat waits if an acknowledgement is
lost. There is no C++ change and no attempt to increase a remote deadline.
This requires ChatGPT to follow the returned pending receipt and perform
subsequent waits; an external platform that disallows follow-up MCP calls
cannot be made to wait indefinitely by the bridge.

The extension **does not execute Harness tools**. Session V2 owns permissions,
sandboxing and tool execution. Each HTTP tool request must carry a live
`hhcos_` turn token (prefix retained for model compatibility, not a COS link).

### MCP catalog follows current Harness tool definitions

The stdio/HTTP MCP bridge reloads the three canonical tool JSON files
(`package/tools/src/tool_definitions.json`,
`package/tools/src/tool_groups/standard.json`, and
`package/tools/src/tool_groups/computer_use.json`) on each `tools/list`
and `tools/call`. When these change, the advertised catalog and argument
validators are replaced together. It also advertises `tools.listChanged=true`
and watches the three JSON files to send `notifications/tools/list_changed`
without a restart. The independent HTTP host supports GET SSE subscriptions
for this notification; MCP initialization includes a schema-derived server
version. The current batch schemas are
`read({reads:[...]})`, `write({writes:[...]})`,
`edit_file({edits:[...]})`, and `TerminalRun({commands:[...]})`.
`TerminalRun` creates a terminal when `terminalId` is omitted and reuses
one when it is supplied; each command has its own `commandId` and log.
`TerminalInput({terminalId,commandId,text})` queues exact input to a running
PTY command. The old `TerminalWrite` name and its `stopBefore`/`command`
arguments are retired. `Shell`, `glob`, and `grep` are no longer
registered in the standard group. `ListMcp`, `LoadMcp` and
`RequestWorkspaceAccess` are bootstrap tools.

**ChatGPT may cache MCP tool signatures for the lifetime of a conversation,
even if the MCP server sends `list_changed`.** Reconnect/refresh the existing
MCP app or start a new conversation if ChatGPT still exposes old `hh_*`
signatures.
The generic `harness_call` fallback can dispatch a currently registered
Session V2 tool by its exact name and latest arguments with a live turn
token; built-in names are validated against the live canonical schema, and
retired `TerminalWrite` requests are rejected. It never bypasses the current
Session's registration or permissions.
It also has a read-only catalog discovery operation that **does not depend
on refreshing ChatGPT's approved app actions**: call `harness_call` with
`tool_name: "__catalog__"` and `arguments: {}` to list the current
canonical names/required fields, or `arguments: {"names":["read","write"]}`
to read the exact current schemas. Then call the actual tool with the fresh
arguments through `harness_call`. Tool execution still passes through
Session V2 and its live registry/permission checks. ChatGPT's displayed
`hh_*` tool picker still requires the host-side app Refresh/publish flow
for incompatible tool-definition changes.

## Install and start

### Run the updated bridge beside the existing one

For a side-by-side test without stopping the existing ports 20132/20133/20135:

```powershell
npm --prefix plugins/chatgpt-web run start:owned:alternate
```

The alternate process binds only loopback: Responses `127.0.0.1:20136`,
Control API `127.0.0.1:20137`, and MCP HTTP `127.0.0.1:20138`.
The CLI also accepts explicit `--port=...`, `--control-port=...`, and
`--mcp-port=...` arguments. The alternate Control API and conversation mapping
use separate journal files suffixed with `-20137`, and its MCP endpoint
has a separate URL capability. It does not overwrite the existing provider
settings or journal.

Reload the unpacked extension from `chrome://extensions` to grant the
new localhost permission, then open the extension popup and choose
`20137 — bản mới để thử`. It will refuse to switch when a browser task is
still pending, and preserves recovery data per port. The pairing token file
is shared, but is never exposed in logs. To send Harness requests to the
alternate provider, select an endpoint URL pointing to
`http://127.0.0.1:20136/v1/responses`. The existing model configuration
still targets 20132 until you explicitly change it.

**MCP tool routing is separate from Responses routing.** The old MCP
connection still points at the old provider. A test requiring ChatGPT
to call Harness tools via the alternate instance must route its MCP
Streamable HTTP connection to port 20138 through the user's HTTPS proxy
and select that MCP app in ChatGPT. Merely switching the extension's
Control API port does not reroute the existing MCP tunnel.

1. From `D:\homegrowh_harness`, ensure the existing local Responses
   credential is configured, then run `npm --prefix plugins/chatgpt-web run
   start:owned`. It runs the **owned** provider on 20132, Control API on 20133
   and independent MCP HTTP server on 20135. Only one process can own port
   20132; stop the **legacy COS-native provider process** first. Do not stop
   or alter the unrelated COS tunnel/client.
2. Open Chrome or Edge `chrome://extensions`, enable **Developer mode**, choose
   **Load unpacked**, and select
   `D:\homegrowh_harness\plugins\chatgpt-web\extension`. Sign in to
   `https://chatgpt.com/` in that browser.
3. After the owned provider first starts it creates
   `%USERPROFILE%\.homegrowh\chatgpt-web\extension-token`.
   Copy locally with PowerShell (never share the token in a chat or log):

   ```powershell
   Get-Content "$env:USERPROFILE\.homegrowh\chatgpt-web\extension-token" | Set-Clipboard
   ```

   Open the **Homegrowh Web Bridge** extension icon, paste the secret,
   choose **Lưu và kết nối**, and confirm the health message.
4. The existing Harness endpoint remains
   `http://127.0.0.1:20132/v1/responses`. The existing model ID
   `chatgpt-web-cos/native-mcp` is retained as a *compatibility alias* so
   Session V2, Host routing and the tool bridge do not need to change.
   The owned provider does not contact COS despite this legacy model ID.

## Independent MCP endpoint

The MCP HTTP server on `127.0.0.1:20135` supports stateless Streamable HTTP
JSON-RPC. It exposes all built-in Harness tools with their canonical JSON
schemas plus `harness_call`. To use **without a COS tunnel**, publish this
localhost server through a **separately controlled HTTPS reverse proxy** (e.g.
your own domain and tunnel). Configure a new ChatGPT MCP app using the URL:

```text
https://<YOUR-DOMAIN>/mcp/<VALUE-OF-owned-mcp-token>
```

The secret is stored locally in
`%USERPROFILE%\.homegrowh\chatgpt-web\owned-mcp-token` and is not printed.
Use a proxy that preserves the full path and restricts access; TLS must be
valid. Do not publish unprotected local network ports or grant access to the
control API port 20133. The MCP app must be explicitly enabled in ChatGPT.
An MCP app attached to the earlier COS tunnel is a **legacy** path and does
not make the migration independent.

## Integrity and recovery contract

- Before clicking Send, the extension durably claims an input. After a crash,
  an already claimed input is never blindly resubmitted; missing delivery
  receipts expire as explicit failures rather than becoming duplicate chats.
- Every extension update includes the entire observed reply, increasing
  `revision` and an independently checked SHA-256 over UTF-8. Stale/conflicting
  revisions and mismatched hashes are rejected. The API echoes its computed
  hash, which the extension verifies before advancing the revision.
- The Control API persists the user delivery receipt, complete snapshot and
  terminal state atomically using a replacement journal; it never clips text
  to the COS Control API's old 4,000-character limit.
- A provider request may complete only after the corresponding extension
  receives the final browser UI state and saves `final: true`.
- The Responses adapter emits bounded, ordered deltas and a single terminal
  SSE frame **after** the full-text snapshot is available. Browser generation
  can finish before the consumer finishes draining SSE.
- If the browser disappears or the DOM cannot prove completion, the request
  must fail visibly or time out rather than silently claim a complete answer.
- On browser worker restart, a submitted task is never blindly resubmitted.
  The worker attempts to reattach to its tab. If it cannot establish the
  outcome, manual recovery is required to prevent duplicate user prompts.

## Current limitations

### v0.2.4 — Restore CoS Send across stale backend and missing MAIN reader

The Send path now checks `GET /v1/send-protocol` for protocol 2 **before**
editing the ChatGPT composer. A stale Node process from v0.2.3 or earlier is
reported as an explicit restart requirement in the extension popup/diagnostics;
it no longer silently claims and strands the prompt. Unsupported backends
leave a queued task intact without touching ChatGPT or inventing a failure
receipt. **Restart the Owned backend process**, then reload the unpacked
extension through `chrome://extensions` to activate the new send path.

The read-only MAIN-world React ledger is now an optional 4-second pre-Send
probe. If it does not answer (for example, the page reader mounted late or the
React tree changed), the browser marks its baseline unavailable and proceeds
through the **unchanged vendored CoS** `insertPrompt() → send() →
acceptUserReceipt()` flow. Its exact user-message receipt and durable
`beforeSend` authorization still determine acceptance; a missing baseline
can never be fabricated as evidence for a retry. MAIN-world assistant terminal
queries also settle as `unavailable` rather than waiting forever.

An interrupted pre-click authorization can be resumed only if the backend
still proves `attempted-unresolved`. The worker journals a replacement owner
before requesting an atomic owner rotation; late authorizations from the
retired owner then fail. A lost rotation acknowledgement can be rechecked
under that same replacement owner without another Send. Browser tasks left as
ownerless `claimed` by the older backend are reported as unresolved failures
on restart, **not automatically resent**. Inspect the old ChatGPT conversation
before manually retrying such a prompt.

### v0.2.3 — CoS-inspired native Send and continuation checkpoints

Owned Control now distinguishes durable **preparation** from the **irreversible
Send dispatch**. The extension saves its tab, document, and exact pre-click
message baseline, then calls the original MIT CoS `CLF_DOM.send()` with a
`beforeSend` callback. Only when ChatGPT's real Send control is ready does
that callback ask `/v1/authorize` to durably move this input from
`attempted-unresolved` to `dispatched-unresolved`. A worker restart may
recover preparation using its existing owner, but never redispatch after that
fence. Recovery after a potential click is read-only: it may correlate one
new page-owned user message against the recorded baseline, or stay ambiguous.
An authenticated `/v1/receipt` confirms the real user message ID; synthetic
click/clear events are insufficient.

When Session V2 itself requests compaction, the Responses adapter asks ChatGPT
**in chat A** for the summary using `[[HH-HANDOFF:<token>]]`. The routing
journal persists that token before browser delivery. Only a confirmed final
summary advances the mapping. The first follow-up then opens **chat B** and
inserts `[[HH-RESUME:<same-token>]]` followed by the stored summary and the
latest Harness request. The original Harness conversation ID and Session V2
remain the source of tool/permission truth. The extension deliberately does
not click ChatGPT's Stop button or attempt to settle local tools itself: that
belongs to Session V2. Known pre-dispatch HANDOFF failures can be retired;
ambiguous dispatches retain their checkpoint and are never blindly repeated.
The destination RESUME also checks the durable task journal before opening a
new ChatGPT tab. An existing queued, dispatched or completed RESUME with the
same transaction token blocks a duplicate destination Send. If its ACK is
still ambiguous, the bridge intentionally fails closed instead of opening
another chat without evidence.

This is an authenticated Control/Responses implementation with mocked native
browser regression coverage, **not** a claim of a live ChatGPT DOM end-to-end
verification. Reload the unpacked extension in `chrome://extensions` and
restart `start:owned` (or the alternate instance) to load v0.2.3.

### ChatGPT DOM compatibility (October 2026)

The bridge now ships `extension/chatgpt-dom.js` as a separate compatibility
boundary, loaded before `content.js`. Its implementation was informed by the
locally installed Chat On Steroids v2.1.42 `chatgpt-dom.js`, in particular the
legacy `data-message-author-role` shape, the new combined `data-turn-key` /
`data-content-search-unit-key` shell and the `data-chatgpt-search-unit-key`
variant. It excludes user slots, tool controls and interrupted reasoning
containers instead of returning whole turn text. The extension remains
independent of COS and does not request debugger/cookie permissions.

In addition to browser `tabs.onUpdated` URL events, the background worker
reattaches unfinished observers after MV3 service worker restarts. A recovery
only watches the *already submitted* ChatGPT turn; it never clicks Send again.
Starting in extension v0.1.7, the background worker probes the actual adapter
in the tab's top-frame ISOLATED world using `chrome.scripting.executeScript`.
If it is missing on an existing tab after Chrome extension Reload or navigation,
it reinjects the native MAIN-world reader and isolated DOM adapter. Task send
and watcher reattachment now invoke that exact isolated-world adapter through
the scripting execution result; they do **not** trust an ambiguous
`chrome.tabs.sendMessage` reply from obsolete or duplicate listeners.
After a possible Send click, uncertain acknowledgements are **not** retried:
ChatGPT may already have accepted the message. Reload the unpacked extension
in `chrome://extensions` to activate v0.1.7; restarting localhost services
alone does not activate newly edited browser scripts.
The DOM watcher no longer uses presence of an enabled Send button as evidence
of completion, because ChatGPT replaces it with the microphone on an empty
composer. This is still **rendered DOM text**, not the underlying model stream
or guaranteed coverage of tool/media messages. For actual native MCP tool calls,
ChatGPT must have the separately configured MCP app enabled.

### v0.1.8 — ChatGPT-owned Send gating

ChatGPT may temporarily disable Send to throttle repeated requests or while
finishing the prior turn. Its current composer can also render Send as an
unlabeled `type="button"` in the primary-action slot, so the old localized
label/testid selectors may not find it. As in Chat On Steroids' upstream
`chatgpt-dom.js`, v0.1.8 recognizes that slot **only** for one visible,
enabled control tied to the actual draft, excluding voice and stop. Disabled or
ARIA-disabled controls remain blocked; it never forces a click or uses a
synthetic Enter fallback. The content script inserts text through the native
editor command, verifies the draft, and waits up to 55 seconds for ChatGPT
itself to enable Send. If Send remains blocked, the request fails visibly
without clicking. Content readiness is established before claiming the
durable browser delivery lease, avoiding premature lease expiration during
new-tab startup. Reload the unpacked extension to activate v0.1.8.

### v0.1.9 — Original Chat On Steroids Send implementation

The earlier Homegrowh reimplementations failed on real ChatGPT page versions.
v0.1.9 replaces the **entire input and Send decision path** with a byte-for-byte
MIT-licensed copy of upstream Chat On Steroids' `extension/chatgpt-dom.js` at
commit `a43524976cbf1764aff848001d0484fba21fe006`, loaded as
`extension/vendor/chat-on-steroids-dom.js` in Chrome's isolated world before
the Homegrowh content script. Homegrowh invokes the upstream
`CLF_DOM.insertPrompt` followed by `CLF_DOM.send`, including its native
editor insertion, composer ownership, Send gating, and page-owned fresh-user
message acceptance. Homegrowh adds only durable task-ID correlation,
pre-send assistant snapshots and receipt forwarding; it never retries an
ambiguous Send. The separate Homegrowh DOM adapter still reads assistant text.

This is a source-level integration verified by tests, not a claim of a tested
authenticated ChatGPT browser round-trip. After updating the unpacked
extension, reload it in `chrome://extensions` to activate v0.1.9.

### v0.2.0 — Source-ordered public commentary and MCP calls

The original CoS `fiber.js` walks ChatGPT's typed
`turn.items` / nested `chatgpt-reasoning-group.items` in source order,
keeping public assistant-message rows and native MCP/dynamic-tool-call
steps distinct. Its chronology recorder does not wait for a final answer to
place a preceding commentary message ahead of a later tool call.

Homegrowh now uses that same **causal boundary**, instead of requiring a
sometimes-stale `completed: true` flag on every intermediate message:
a visible typed tool successor seals the immutable preceding commentary,
not the whole turn. The flat `turn.messages` form similarly respects the
actual assistant tool invocation. Private `analysis` and tool payloads
remain excluded from text deltas.

Because Session V2's SSE output is append-only, an actual MCP tool request
also performs a short, event-acknowledged order barrier. The browser watcher
must read the corresponding new-turn native tool step, publish the exact
immutable messages preceding it to the authenticated Control journal, then
acknowledge the barrier. The provider replays those saved messages in source
order **before** emitting `response.function_call_arguments.delta`, without
waiting for `final_answer`. The barrier remains pending until the browser
confirms source order or the owning Session V2 turn is cancelled. It never
guesses order from a quiet timer. Completed messages remain one whole SSE
text delta each.

### Long-running Shell tool results

Previous versions imposed a 100-second MCP tool-result deadline in
`tool-relay.mjs` and separate 110-second HTTP deadlines in the two MCP hosts.
These incorrectly failed while a Shell job was still running in Session V2.
Those deadlines have been removed. Both MCP hosts now use native
`http.request` with no fixed response-header deadline, rather than a fetch
transport with a hidden header timeout. MCP results stay pending until
Session V2 returns a real tool result, the caller cancels, or the connection
closes. The tool-order barrier is also driven by browser acknowledgement or
explicit cancellation, not a guessed eight-second duration.

The original CoS DOM sender remains vendored except for the documented
optional no-timeout override of its send readiness timer; chronology handling
is a Homegrowh adaptation of CoS's typed ordering to Session V2 SSE, not a
byte-for-byte copy of the entire CoS Fiber/recorder implementation. Reload
the unpacked browser extension to v0.2.0 **and restart the owned provider**
to activate the new Control API tool synchronization endpoints.

### v0.2.1 — No bridge-owned expiry for active requests

Removed expiry-based failures in the owned ChatGPT Web bridge: model generation
(formerly 275 seconds), claimed browser send lease (90 seconds), sender
readiness and user-message receipt (30 seconds), MAIN-world message reads
(1.25 seconds), assistant watch (12 minutes), Chrome control HTTP (18 seconds),
browser script readiness retry limit, and session delivery resolution
(330 seconds). The earlier tool-result (100/110 seconds) and tool-order
barrier (8 seconds) limits remain removed.

The upstream Chat On Steroids `send()` implementation is retained with a
minimal MIT-compliant modification: `acceptanceTimeoutMs: null` now disables
the readiness timer. The browser still checks ownership, native send-button
enablement, and exact accepted user receipts. Explicit errors, cancellation,
tab closure, invalid data and actual HTTP disconnect still terminate requests;
normal polling, scheduling and SSE keepalives are not request timeouts.

Restart the owned Node provider and reload the unpacked Chrome extension
(version 0.2.1) to apply both sides. Browser/ChatGPT, HTTPS proxies and Session V2
may have independent external limits not controlled by this plugin.

### Recovery from interrupted MCP transport and localhost outages

An MCP client's HTTP request can disconnect or be aborted while the actual
Session V2 tool is still running. The relay now attaches an **identical**
retry (same active turn token, tool name, and serialized arguments) to the
existing tool result promise. It never emits another Responses function_call
or repeats a side-effecting Shell/write operation. Concurrent calls with
different arguments remain rejected; explicit turn cancellation still
rejects all waiters. This recovery also applies while the browser's tool-order
barrier is in progress. A new HTTP/SSE request is still required for the
authenticated Session V2 function_call_output.

The extension distinguishes temporary localhost network interruptions and
502/503/504 responses from durable errors. On those transport interruptions
the browser watcher retains its existing message evidence and retries on a
later poll, rather than sending /v1/fail and terminating the ChatGPT turn.
The owned Control journal also acknowledges duplicate stable final messages
when a completed snapshot was saved but Chrome lost the HTTP acknowledgement.
It never accepts rewritten completed content or duplicates a final turn_end.

These are **recovery semantics, not arbitrary new deadlines**. If ChatGPT
itself definitively ends the model turn, Session V2 cancels the turn, or an
external MCP provider enforces an absolute request limit and refuses to
resume, this bridge cannot manufacture a successful result or make that
third-party limit disappear. Restart the Node provider and reload the
unpacked extension to activate the changes.

### v0.2.2 — Lost Chrome acknowledgements are not model failures

The content watcher now distinguishes a rejected Chrome `runtime.sendMessage`
(or a missing reply) from an explicit error returned by the authenticated
Control API. A closed MV3 message channel keeps the same watcher and immutable
message evidence alive for its next observation cycle, without sending
`/v1/fail`, clicking Send again, or imposing a new expiry. A revoked extension
context still disposes its observers/listeners; an actual digest mismatch or
durable protocol rejection still fails visibly.

A final snapshot may already be committed in both Control and Chrome storage
when Chrome loses the reply. The same authorized tab can now replay its
snapshot even in the local `completed` phase. Control must validate its stable
message ID, content and SHA-256; the worker never fabricates an ACK or reopens
the completed turn. The read-only tool preflight permits this replay, but a
completed task cannot acknowledge another tool-order barrier.

On worker startup and watcher reattachment, the worker first restores the
idempotent `/v1/receipt` for a locally `submitted` task. This covers suspension
between saving browser submission and receiving the Control receipt. It never
replays the prompt or assumes that a merely `claimed` input was submitted.

Reload the unpacked **Homegrowh Web Bridge 0.2.2** in Chrome to activate these
extension-only fixes. Plugin APIs, Control wire protocol and Session timeout/
cancellation policy are unchanged. This does not remove browser, ChatGPT or
remote proxy limits, nor recover evidence lost in a full page/process crash.

### Output latency and text fidelity — native authored Markdown (v0.1.5)

The owned provider does not expose ChatGPT's private raw model tokens. The
MAIN-world, read-only `terminal-main.js` now first reads ChatGPT's **typed,
public authored** assistant messages from the committed React turn
(`turn.messages`, or GPT-6 `turn.items` including nested public messages).
For typed `content_type: "text"` it uses the original string parts; for DIL
shell replies it reads the unique same-message `fallbackMarkdown` reference
and unescapes display-only Markdown punctuation/entities without changing
fenced code or LaTeX. This is substantially more faithful than reconstructing
Markdown from the rendered DOM. Hidden private analysis, tool payloads and
unrelated DIL references are never included.

If the page exposes no usable typed public source, the original
`chatgpt-dom.js` rendered-Markdown reconstruction remains a guarded fallback.
That fallback is necessarily lossy; neither path is guaranteed to remain
compatible with future unsupported ChatGPT UI changes.

**v0.1.5 completed-message SSE policy:** The native turn probe distinguishes
`completed: true` on an individual public assistant message (including
`commentary`) from the full turn's `final_answer` with `end_turn` evidence.
Only a completed message becomes an immutable Control API segment, with its
own stable message ID, SHA-256 and replay-safe deduplication. Control maintains
one canonical aggregated transcript and compact segment byte boundaries;
provider polling can reconstruct every completed segment even when multiple
arrive between two polls. `bufferFinalText: false` forwards them immediately
to **one complete `response.output_text.delta` SSE event per message**, with
`deltaIntervalMs: 0` (no artificial character pacing). The user's Harness
parses these regular SSE deltas, not the terminal `response.output` body.
The next message's delta begins with `\n\n` to preserve cumulative text
without retransmitting previous content.

The owner records and correlates all settled public messages by stable
identities, preserving their model order across tool calls and browser polling.
The extension persists the pre-Send native message-ID baseline and reuses it
on service-worker recovery. If that baseline could not be established for an
existing chat, it refuses to treat an old native final as the new turn and
uses the older guarded DOM/terminal join instead.
The Responses adapter reconstructs collapsed Control API segment boundaries
using each segment's own message ID (not the aggregate event ID), so two
intermediate messages followed by a final answer remain three ordered complete
delta events, even when all three were recorded between consecutive polls.
An exact verified native final also seals prior public commentary whose
individual UI status remained `in_progress`; it never closes a turn merely
because the composer is idle or the Stop control disappeared.

The bridge still emits `response.completed` **only** after a genuine final
answer, or at the Responses tool-round boundary when emitting an actual
`function_call`. Subsequent text after Session V2's `function_call_output`
is forwarded to a *new* authenticated Responses HTTP stream using only the
unseen suffix. The previous text is never replayed; FIFO ordering and socket
backpressure are unchanged. A message still generating is buffered in the
browser and is NOT speculatively turned into an immutable delta.

Token usage reported to Session V2 remains a **local character-count estimate**
(`_hh_estimated: true`), not ChatGPT's actual token accounting.

### Native terminal gate (v0.1.3)

The previous DOM-only completion rule (idle composer, Copy button, no Stop,
1.5–25-second quiet time) was unsafe: GPT-6 can render a commentary message such
as "I'll read the file" and then issue an MCP tool call later. Marking that
commentary `final` closes the Responses stream and prevents Session V2 from
receiving the tool call. The DOM watcher therefore **never** closes a turn from
that heuristic. An isolated-world probe asks the small independent
`terminal-main.js` helper to inspect only the current React turn's allowlisted
status. The helper requires a matching assistant `final_answer` item with
`completed=true` and native turn `status='complete'`. React root commit is
verified before using any terminal evidence, and old or unmatched turns are
rejected. No React objects, tool arguments or account information cross worlds.

When native turn evidence is unavailable (for example after an unsupported
ChatGPT renderer change), the SSE remains open until the existing explicit
timeout/failure instead of reporting a false completion. The provider's
backpressure and real Session V2 MCP tool loop are unchanged.
This is not a guarantee that ChatGPT will decide to call a tool:
it must have the Homegrowh MCP app enabled and actually invoke it.

Run `node --test plugins/chatgpt-web/tests/extension-*.test.mjs` for selector,
recovery, no-duplicate-send and completion regression checks. Real live E2E
requires the user's Chrome to reload the unpacked extension followed by a
browser test; do not silently claim live success from these simulated tests.

**Typed authored text is not a private provider token stream.** The extension
reads only public authored text available in the ChatGPT page's current model,
or the rendered assistant DOM fallback. It does not read hidden reasoning,
original wire tokens, images or file bytes. The transport checks exact text
integrity between a captured message and its corresponding SSE delta, but it
cannot promise byte-for-byte equivalence to an inaccessible private stream.
Real Chrome end-to-end acceptance requires reloading this unpacked extension
(version 0.1.5) and verifying an authenticated turn with several intermediate
messages and a native MCP tool call.

To test the backend without logging into ChatGPT or installing the extension:

```powershell
node --test plugins/chatgpt-web/tests/owned-control.test.mjs
npm --prefix plugins/chatgpt-web test
```
