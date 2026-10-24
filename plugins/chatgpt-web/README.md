# ChatGPT Web provider for Homegrowth Harness

## New: independent Homegrowh browser Control API and extension

See [OWNED_BROWSER_BRIDGE.md](./OWNED_BROWSER_BRIDGE.md) for the Homegrowh-owned
browser extension, localhost Control API and independent MCP HTTP server. Use
`npm --prefix plugins/chatgpt-web run start:owned` to create the local pairing
token, then pair the browser extension as described in that guide.
The older COS integration below is retained only as a migration fallback.

## Native MCP through Chat On Steroids Control API (experimental)

This is a separate, opt-in provider. The path is **Harness Session V2 -> COS
Control API -> ChatGPT thread with the Homegrowh Harness MCP app selected ->
official tunnel-client -> `mcp-stdio.mjs` -> COS native gateway -> native
Responses `function_call` -> Session V2**. Only Session V2 executes or approves
tools. Textual `HH_CALL` directives are neither requested nor parsed in this mode.

The COS Control API does **not** attach an MCP app to ChatGPT conversations.
The Homegrowh Harness app must be available/enabled in ChatGPT for native tools
to work. The default is **persistent routing**: no COS Session ID is needed.
The Host binds the trusted Harness conversation ID to the provider URL query:
`http://127.0.0.1:20132/v1/responses?hh_conversation_id=...`.
The existing localhost `/responses` route in `configs/model_protocol.json`
uses the standard Responses DSL: Session V2 already recognizes the endpoint
and tool stream, so **no new Session V2 endpoint or C++ branch is required**. The
local ChatGPT bridge reads the URL query and maps it to a confirmed COS session.
Each subsequent
Harness Send returns to **the same** ChatGPT conversation. The bridge sends
only the latest Harness user prompt plus the active MCP tool instructions;
it **discards Harness transcript history** because ChatGPT.com already owns
the conversational history. Every pending turn has a separate `hhcos_` token
and correlates to the submitted message and COS model turn. Distinct Harness
conversations may run concurrently but one conversation is serialized.

**Compaction**: the unmodified Session V2 produces its usual transcript +
configured compaction prompt. The bridge recognizes the configured prompt
when the request has no tools or instructions, discards the repeated transcript,
and forwards **only** the compaction prompt
to the current ChatGPT thread.
It sends
not the transcript. Once ChatGPT finishes a genuine summary, the bridge
checkpoints that summary and clears the active COS session. The next user
prompt creates a new ChatGPT conversation seeded with the saved summary;
its delivery receipt appends the new COS session ID to the same Harness
conversation. The saved routing database contains an ordered list of COS
segments and the pending checkpoint, not the entire chat history.

From the repo root, after the existing MCP tunnel is connected and healthy:

```powershell
# Run once for all Harness conversations (automatic, no session ID).
node plugins/chatgpt-web/src/cos-cli.mjs --native-mcp

# Optional: see known COS sessions if you want to pin a specific ChatGPT chat.
node --input-type=module -e "import {steroidsControl as c} from './plugins/chatgpt-web/src/steroids-control.mjs';const s=await c.sessions({limit:20});console.table(s.sessions.map(x=>({id:x.id,title:x.title,model:x.model})))"

# Optional pinned mode: one COS session, serialized, for troubleshooting only.
node plugins/chatgpt-web/src/cos-cli.mjs --native-mcp --cos-session-id=<COS_SESSION_ID>

# Alternative: after an approved COS send, wait for its delivery receipt and
# automatically bind to the exact delivered session (never the queued ID).
node plugins/chatgpt-web/src/cos-cli.mjs --native-mcp --cos-input-id=<COS_INPUT_UUID>
```

Choose `chatgpt-web-cos/native-mcp` in Harness. The native provider listens on
`127.0.0.1:20132` and exposes the standard `/v1/responses` path.
The MCP stdio server dispatches only tokens prefixed
`hhcos_` there. Legacy `hhturn_` calls continue to port `20130`.
COS-native defaults to **buffer-first**: COS is allowed to finish its entire
assistant reply before the adapter starts draining it to Harness. The final
confirmed text is segmented by Unicode code points into Responses
`response.output_text.delta` frames (up to 48 Unicode code points every 35 ms by
default). The adapter keeps the original text and creates each frame only when
the consumer is ready, rather than expanding a large answer into thousands of
queued JSON frames. This deliberate lag avoids flooding Session V2 with a large COS
snapshot or emitting text that COS could revise before completion. The final
`response.completed` is emitted only after all delta frames have drained.
For diagnostics, `bufferFinalText:false` in `createCosGateway` can restore
live snapshot forwarding; this is not the production default. COS does not
expose the original provider token stream, so the adapter's deltas are
transport segments, **not** genuine provider tokens. COS's `user_message`
event may truncate the submitted
prompt at 4000 characters and use a different ID from `turn_start`: the bridge
checks the confirmed destination and message prefix/length, then follows the
actual `turn_start` ID before forwarding assistant text. If a COS snapshot is
rewritten instead of extended, the bridge fails rather than inventing deltas.
The owned browser bridge has no model-response or MCP tool-result wall-clock
deadline. A persistent Shell may run as long as Session V2 permits, and its
result can arrive after ChatGPT's previous response without losing the answer.
The owning request may still be cancelled explicitly or closed on connection
failure. These changes do not override Session V2 or external proxy limits.
The Responses adapter has a per-round FIFO SSE queue. `res.write(false)` pauses
emission until Node reports `drain`, and `response.completed` is queued behind
all remaining text items/deltas before socket `finish`. When ChatGPT finishes
while Session V2 is still executing a tool, the adapter retains the final COS
snapshot **and the terminal result** without ending the model turn; they are
replayed only after the next `function_call_output` starts a new Responses
request. The linked Harness conversation remains locked through terminal SSE
flush, not merely until ChatGPT.com reports its model turn completed.
After installing this change, restart the **Harness tunnel runtime only once**
so its long-running `mcp-stdio.mjs` loads the new token router. Confirm the
control-plane poll is successful before the first test; do not recreate the
ChatGPT MCP application or change its tunnel ID. Avoid tool calls with a
session already busy with another ChatGPT turn.

The adapter exposes all **canonical built-in Session V2 tools** from the
bootstrap, standard and Computer Use catalogs (`hh_LoadTool`, `hh_read`,
`hh_ComputerScreenshotWindow`, etc.). Each has the real current JSON schema
nested under `arguments` plus a required `turn_token`. All built-in schemas
are advertised up front; Session V2 still allows only the tools registered in
the current Responses request. Tools from separately connected MCP servers
are not in this fixed catalog; they can use the existing `harness_call`
dispatcher with their Session V2-registered names. The
older `harness_call` dispatcher remains available for compatibility and
Session-owned tools outside the canonical catalog. A native call like
  `hh_read({turn_token: <active-turn-token>, arguments: {reads: [{filePath: "CONTRACT.md"}]}})`
is forwarded to the Session V2 Responses tool loop; this sidecar **never
executes tools itself**. `LoadTool({group:"standard"})` is a real native
Session V2 tool: the resulting next Responses request refreshes the active
MCP tool allowlist. Only tools declared by that request can run, even if
more tools appear in MCP discovery. The active token comes
only from a live Harness-initiated turn: an ordinary ChatGPT thread without
that token cannot call the repo just because the app is enabled.

After changing the canonical JSON schemas, the running stdio MCP sidecar
detects the file change and emits `notifications/tools/list_changed`.
The independent HTTP MCP server supports the same notification on a
Streamable HTTP GET SSE subscription (2025-11-25). On initialization the MCP
server also exposes a schema-derived version so clients can detect changes.
Clients that support list-change notifications can re-fetch `tools/list`.
ChatGPT may independently cache a tool signature: if refreshing the app does
not update a previously cached `hh_*` function, use the existing
`harness_call` dispatcher with the new arguments, and reconnect the existing
MCP app or open a new chat with it. Do **not** create another MCP app or tunnel. If
ChatGPT does not select the app, no native tool item can be produced. COS
cannot expose vendor-billed token counts; any usage reported is explicitly
marked as estimated.

This is the **regular ChatGPT web session**, NOT the Codex gateway, API billing,
or Sign in with ChatGPT plan-sharing OAuth. It uses the open-source
[`miuuyy/codex-chatgpt-web`](https://github.com/miuuyy/codex-chatgpt-web)
browser engine v6.1.12, MIT licensed. The upstream source is pinned to commit
`cdfceafd51df9ab6f19818c145eac5a99c593a3d` and installed **outside this repository**.

## One-time installation (Windows)

Use Node 24, Git, Chrome/Chromium and Bun **1.4.0 or later**. Never run the
upstream `codex-chatgpt-web setup` command from this integration: it installs
routes into Codex's own configuration, which Homegrowth Harness does not need.

From the Homegrowth Harness repository root:

```powershell
node plugins/chatgpt-web/src/prepare.mjs install
node plugins/chatgpt-web/src/prepare.mjs login
node plugins/chatgpt-web/src/cli.mjs --managed-engine
```

The install command pins/verifies the reference engine, downloads its locked
dependencies, and creates a **separate browser profile** at
`%USERPROFILE%\.homegrowh\chatgpt-web\browser-profile`. It also stores a random
DPAPI-protected local proxy key and sets `chatgpt-web/local` in the Harness
Credential Manager. It never touches `~/.codex/config.toml` or the Codex route.

The login command opens the browser to sign into your ordinary ChatGPT account
and requires your direct interaction. Authentication cookies remain under the
isolated browser profile, not in Harness/Session/SQLite. Do not share that
profile. The last command starts the browser engine (unless one is already
listening) and the authenticated local provider bridge.

**Login already open on Windows:** Only run one `login` at a time. Finish
signing in inside the dedicated Chrome window, verify the ChatGPT composer
appears, and **close the entire dedicated Chrome instance** (not your normal
Chrome windows). The still-running first login command then reopens the profile
under Playwright and saves `browser/storage-state.json`. If you run `login`
again while that Chrome window is open, the plugin prints the existing Chrome
PID and refuses the duplicate launch; it will not terminate that login.

`configs/settings.toml` exposes a sample model:

- Endpoint `http://127.0.0.1:20130/v1/responses`
- Model `chatgpt-web/gpt-5.6-sol` (verified by a completed Web turn on the initial account)
- Credential signature `chatgpt-web/local`

The plugin provides `start`, `status`, `list_models`, `stop`, `get_error` through
the normal plugin loader. `start` verifies upstream `/healthz`, and rejects
the wrong service; it does not invoke Codex CLI. `list_models` only returns
`chatgpt-web/` IDs. Other model IDs are refused before the engine can use its
native Codex/API passthrough. The browser-only gateway attaches a deterministic
**turn identity and current user message ID** understood by the upstream
Codex-oriented browser adapter. The identity is stable for the same logical
user instruction while Session V2 appends tool results; it never asserts Codex
filesystem/sandbox authority. Full mode requests fail closed until a real
trusted turn owner exists. The bridge does not retry, downgrade, silently
switch models or acknowledge incomplete SSE as success.

## MCP tools and outbound tunnel (plugin-owned)

The plugin also supports an experimental `--mcp-relay` that converts ChatGPT
connector calls into normal Session V2 Responses `function_call` events, then
uses the **actual Session V2 tool result** from the next Responses request as
the MCP result. Session V2 continues to own sandbox, tool approval, tool worker,
history and persisted results. No plugin code executes tools outside Session V2.

OpenAI's **official** `tunnel-client` v0.0.16 is installed via upstream's
checksum-verified installer. Tunnel credentials are kept only under the private
browser-profile home; no key string is passed as a command argument:

```powershell
node plugins/chatgpt-web/src/tunnel.mjs install
node plugins/chatgpt-web/src/tunnel.mjs connect <your_tunnel_id> <path_to_existing_runtime_key_file>
node plugins/chatgpt-web/src/tunnel.mjs status
node plugins/chatgpt-web/src/tunnel.mjs id
node plugins/chatgpt-web/src/cli.mjs --managed-engine --mcp-relay
```

After connecting the tunnel, open ChatGPT **Plugins → + → Add custom MCP server**
(when available to the account/workspace), enter a name such as `Homegrowh Harness`,
select **Connection: Tunnel**, and enter the ID printed by `tunnel.mjs id`.
Choose **Authentication: None**; review action permissions. A connected or
`ready=true` local tunnel does
NOT prove that a remote ChatGPT connector has been attached. The MCP server
advertises the `harness_call` tool and a per-turn `turn_token` carried only in
the in-progress ChatGPT Web request. Calls with wrong turn identity or a tool
not offered by that Session are rejected. On cancellation or missing tool result
the pending call times out; it never fabricates successful execution.

`hh_TerminalManager` uses the live canonical schema: `arguments:{}` reports all
terminals owned by the current Harness conversation, `arguments:{terminalId:"..."}`
selects one, and `arguments:{terminalIds:["...","..."]}` selects several.
The generic `harness_call` supports the same arguments with
`tool_name:"TerminalManager"`. If ChatGPT has cached an older tool schema,
call `harness_call` with `tool_name:"__catalog__"` and
`arguments:{names:["TerminalManager"]}` to see the latest definition.

The terminal MCP contract now exposes `hh_TerminalRun` and
`hh_TerminalInput`. `TerminalRun` always requires `commands` with 1–32
nonempty command strings, including a single command as a one-element array.
Omit `terminalId` to create a terminal, or provide an existing `terminalId`
to reuse it. Each command receives its own `commandId`, process and log;
`yield_time_ms` is one wait for the entire batch. `TerminalInput` accepts
`{terminalId,commandId,text}` and queues exact stdin text to that command's
running PTY; include `\n` in `text` when an Enter is needed. It acknowledges
queueing, not consumption. `TerminalWrite`, `command`, `stopBefore`,
`columns` and `rows` are retired arguments. For stale ChatGPT schemas call
`harness_call` with `tool_name:"__catalog__"` and
`arguments:{names:["TerminalRun","TerminalInput"]}`; the dispatcher also
validates these tools against the live canonical schemas.

To replace the API key **without creating a new tunnel ID**, disconnect the
existing runtime first. On Windows, copy a newly created *OpenAI tunnel runtime*
API key to the clipboard, then run these commands from the repository root:

```powershell
node plugins/chatgpt-web/src/setup-cli.mjs disconnect
node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID --from-clipboard
node plugins/chatgpt-web/src/setup-cli.mjs status
```

The key is read from the clipboard and stored by `lib/secrets`, not placed in
shell history, a command argument or the repository. Reusing the ID preserves
the remote custom MCP app's tunnel association; the new tunnel process loads
the current canonical tool catalog.

If borrowing a tunnel ID already used by another app, only **one** tunnel-client
stdio runtime can run on that ID at a time. The `connect` command refuses a
second live runtime. Reuse may require refreshing the ChatGPT connector's MCP
tool catalog when switching runtimes.

This relay requires a ChatGPT plan/workspace with custom MCP connector access
and a tunnel runtime key (`Tunnels Read + Use`). Both are controlled by OpenAI,
not by Harness. Without an attached connector, Web chat still responds in its
original tool-free mode. Do not mistake the relay's local integration tests
for a verified ChatGPT → tunnel → Session V2 live loop.

**Account limit:** As of October 2026, OpenAI's custom MCP full tool/write
integration is restricted to Business/Enterprise/Edu beta; Plus may not have the
`Add custom MCP server` action at all. See the official docs:
https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt

## Tool execution modes

**Browser-only** upstream mode still streams ordinary ChatGPT Web answers.
The plugin's optional MCP relay lets a separately attached ChatGPT connector
request tools from the active Session V2, without enabling upstream's
Codex-specific Full mode (which demands authenticated *Codex* rollout files).
The upstream browser may still show an informational "Local tools unavailable"
warning; that warning refers to upstream's Codex broker, not to the plugin-owned
MCP relay. The custom connector must be enabled in the ChatGPT session.

ChatGPT Web automation is unofficial. UI changes, account eligibility, quotas,
workspace policy and OpenAI Terms of Use may prevent use. This provider does not
bypass those restrictions. Browser-only mode can still be used for reasoning in
Homegrowth Harness while Session V2 remains the sole owner of local tools.

## Chat On Steroids Control API adapter and browser bridge

Separate from the MCP tunnel, the plugin exposes Chat On Steroids' authenticated
localhost Control API as APIs 6–12. Enable **Local control API** in the desktop
app's Settings. Read-only calls require the app-generated endpoint and token in
`%APPDATA%\chat-on-steroids\control-api`. API 9 additionally requires **Allow
actions** in the app and `allow_external_send: true` on that exact request.
None of these endpoints claims to execute a native Harness Session V2 tool.

API 12 (`steroids_transport_status`) reads `/v1/status` and optionally a
specific queued input. It reports the difference between a connected tunnel,
a running browser bridge, and a *present* Chrome extension:

```powershell
node --input-type=module -e "import {plugin} from './plugins/chatgpt-web/src/index.mjs'; console.log(JSON.stringify(await plugin.invoke({api:12,input:{}}),null,2));"
```

If the diagnostic says `browser_extension_not_present`, open Chrome's
`chrome://extensions/`, turn on Developer mode, use **Load unpacked** and select
`%APPDATA%\chat-on-steroids\extension`. Keep an authenticated ChatGPT tab open;
use the extension's own connection controls. Confirm `browserBridge.present`
becomes true before sending another message. Chrome extension installation
requires the user's browser action; the plugin never changes browser settings.
Review the extension's broad permissions (including browser debugger) before
installing. A successful send into Chat On Steroids' input queue does **not**
guarantee delivery to a model or a Session V2 tool loop.

### Experimental text-to-tool Responses provider

The *optional* `src/cos-cli.mjs` exposes a separate loopback Responses provider
on `127.0.0.1:20131`, with model ID `chatgpt-web-cos/default`. It uses the
already connected Chat On Steroids Control API (no OpenAI API billing) and
requires its **Allow actions** setting. It does not modify the existing
`20130` browser-based ChatGPT Web provider or the native Session V2 runtime:

```powershell
node plugins/chatgpt-web/src/cos-cli.mjs
```

Unlike a native MCP connector, this experimental adapter gives ChatGPT a short
text protocol (`HH_CALL:ToolName:key=value`) and validates the returned tool
name and argument schema against the **tools supplied by Session V2**. Only
then does it emit native Responses `function_call` SSE. The plugin never
executes the tool: Session V2 still owns actual tool execution, sandbox and
approvals, and sends real `function_call_output` in a subsequent request.
Malformed or unregistered calls fail closed; there is no guessed execution.
The assistant's ordinary text goes through the same provider as a final answer.

Limitations: this text protocol is **not MCP**, model compliance is not
guaranteed, there is no token-by-token streaming (the output is emitted after
ChatGPT finishes its turn), each provider request opens a new COS browser chat,
and slow browser preparation can approach Session V2's provider idle limit.
ChatGPT's browser does not expose exact per-request token usage; the bridge
therefore emits conservative character-based **estimated** usage, explicitly
marked `_hh_estimated=true`, to satisfy Session V2 context checkpoints. It is
not a billing metric and may differ from actual model token consumption.
This is for testing, not a production-trust equivalent to native function calls.

## Test

```powershell
node --test plugins/chatgpt-web/tests/*.test.mjs
npm run verify:quick
npm run verify:semantic
```
# Direct MCP tool-only mode (`turn_token: "normal"`)

The native ChatGPT Web MCP tools keep **the exact existing argument schemas**.
Use a real `hhcos_...` / `hhturn_...` token for a live Harness Session V2
request, or use the literal `"normal"` as `turn_token` to dispatch directly to
the plugin-owned tool executor. The `normal` marker is *not* a reusable Session
V2 capability and is never forwarded to ToolRelay.

For example, in a regular ChatGPT Web conversation (no Harness model request):

```json
{"turn_token":"normal","arguments":{"reads":[{"filePath":"plugins/chatgpt-web/package.json"}]}}
```

Call `hh_read` with this value, or use the existing `harness_call` tool with
`{"turn_token":"normal","tool_name":"read","arguments":{"reads":[...]}}`.
Both MCP stdio tunnel and plugin-owned Streamable HTTP support the same route.

The direct executor forks an existing compiled `@hh/tools` tool-host process
under **Node 24+ `--permission`**, with filesystem reads limited to the local
Harness workspace. It deliberately does not run tools without this OS process
restriction, and never starts a fake model Request. `read`, `glob`, and `grep`
are supported. `write` is available only when the backend was explicitly
launched with `HH_CHATGPT_WEB_NORMAL_WRITE=1`; writes remain confined to the
workspace and the tool's own read-before-overwrite rule is preserved. Terminal,
Computer Use, shell, edit_file and network tools still require their normal
Session-owned executor and return an explicit error in direct mode instead of
silently bypassing permissions.

The workspace defaults to the repository that contains the plugin. The optional
`HH_CHATGPT_WEB_NORMAL_WORKSPACE` must resolve to a directory containing the
trusted compiled tool host; configuring an unrelated directory is refused
instead of granting that process read access to two unrelated workspaces.
Compile `package/tools` if its `dist/src/_runtime/tool_host.js` is absent.

Normal mode tool calls use MCP's existing `pending_id` / `__await__` mechanism
for long calls and the same output-to-model text projection. It does not depend
on LoadTool and does not reuse an active Harness conversation's permissions.

