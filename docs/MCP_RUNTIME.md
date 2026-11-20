# MCP runtime and deferred tools

`lib/mcp-workspace` owns `configs/mcp.toml`, metadata, the connection choice,
actual readiness, catalog revisions/generations and the native peer lifecycle.
Chat Workspace calls the declared root facade `createMcpManager` directly; it
owns the manager reference and disposes it at shutdown. Bootstrap supplies the
trusted config path, executable, Hub route and explicit sandbox policy. There is
no extra Plugin Service hop for these same-process calls. This library has no manifest or Plugin Service. Chat Workspace owns the native
peer adapter and injects it as `startPeer`; the library does not import the
Host, Chat Workspace internals, or another library.

Entries retain the public `[mcpServers.<id>]` client format, with metadata `name`,
`description`, `connected` and optional `connection_kind`. New entries always
use `connected = false`; creating an entry never opens a transport. A stored
true choice is restored once at startup. UI `connected` is true only after the
explicit version-specific readiness operation succeeds. Failures are reported
with their original six-field HHError, without retries or version fallback.

`package/mcp_runtime` composes public `mcp_client` and Message Hub APIs. The
generic client library remains independent. A standalone debug executable and
the production `homegrowth_harness.exe -- mcp_client_runtime` role use the same
implementation. Chat Workspace's peer adapter owns this process; the process owns each
Connection and its stdio child. Shutdown drains bounded work and closes every
owned transport. IPC remains at this real process boundary.

The MCP service wire is UTF-8 JSON over the existing Hub. Request fields are
`version:1`, `id`, `method`, `reply_address`, and operation input. Operations:
`connect` (`server_id`, `entry`), `disconnect` (`server_id`), `list`, `tools`
(`server_id`), `call` (`server_id`, `generation`, `name`, `arguments`), `shutdown`.
Replies are `{version:1,id,result:{value,error}}`, with exclusive Result branches.
State/error notifications go to the Chat Workspace-owned event address, independently of
the request reply. Receipt delivery never substitutes for a correlated result.
Generation binds tools/calls to one successful connection lifetime.
The `tools` reply includes `server_name` from the connected Chat Workspace-configured
`name`, independently of `server_id`. Session retains both: ID routes calls,
while the display name is immutable for the loaded generation.

Desktop adds `mcp_list`, `mcp_create` and `mcp_connect` requests and `mcp_catalog`
events to its neutral wire. UI owns panel/navigation/loading/pending state only.
No generic Host imports a UI/plugin implementation; Chat Workspace composition
uses the MCP library's declared public root only. Native service errors, configuration
errors and tool RPC failures all reach the existing error banner intact.

Bootstrap tool definitions add `ListMcp({})` and
`LoadMcp({servers:[server_id,...]})`. The selection is required, nonempty and
contains distinct literal IDs. There is no load-all operation, wildcard expansion
or implicit connection. Unselected MCPs are never queried. List returns only ready connections.
Configured-but-disconnected entries are never listed to the model. Loading
never connects. It fetches tools/list (including pagination), validates the
definitions, creates stable namespaced aliases and stages the whole batch
atomically in Session. The next provider Request receives those definitions;
the current Request and its approvals retain their original schema. Loaded
MCP calls go through Hub to their original server/tool, not the ordinary tool
worker. Disconnect/reconnect invalidates old generations; no implicit reload.

Session's trusted `conversation.mcp_endpoint` and `conversation.mcp_address`
route is optional and must be supplied as a pair. Chat Workspace injects it, never
model arguments. Missing route means no connected MCP servers; LoadMcp fails
explicitly. Session owns loaded definitions, alias routing, context estimates,
tool call/result pairing and cancellation. MCP transport work does not replace
Session, alter the DB contract or confer new sandbox permissions.

Catalogs are capped at 256 pages and 8 MiB of serialized tool entries so one
server cannot keep a worker indefinitely or exceed the Hub response frame.
Repeated cursors, excess pages/bytes and shutdown between pages return an HHError;
no partial catalog is published as success. Each transport operation retains
the configured client timeout. The service has two workers and a bounded queue.

Desktop catalog snapshots carry a monotonic revision; UI discards stale list
replies. Chat Workspace reads the catalog at startup, on focus/reconnect and
when opening the + menu; live `mcp_catalog` events update the MCP page and the
composer from the same snapshot. Only ready connections appear as available
references. Menu entries use the same neutral row typography as Attach image;
selected references are plain blue names inline at the textarea caret, without
icons, chips, badges, remove buttons or a separate attachment row. Native text
selection, typing and deletion edit the name like ordinary prompt text. Editing
or deleting a name drops its MCP reference. Selection is
unique by server ID and does not connect a server, load tools or widen permissions.
Send serializes the selected names/IDs into the native user prompt (including
image prompts and text-only interventions); rejected sends retain the draft.
Opening MCP keeps the chat DOM mounted. The database and existing
projection contract are unchanged; MCP manager/alias events use the normal
canonical call/result history, without adding new specialized tool renderers.

Session's EventPort `tool_snapshot`, `tool_ready`, `tool_call` and `tool_result`
carry an additional `data.origin` for MCP tools. Loaded aliases use
`{kind:"mcp",server_id,server_name,generation,tool_name}` from Session's authoritative
route table; `ListMcp`/`LoadMcp` use `{kind:"mcp",role:"manager",tool_name}`.
Desktop's generic MCP tool renderer labels tool rows using `server_name` only,
never `server_id` or the alias; the bubble preserves the raw JSON result content.
`mcp_error` also carries `data.call_id` and `data.origin`, alongside the
unchanged six-field `data.error`. Ordinary tools have no `origin` field.
These are EventPort metadata fields, not additions to the canonical tool
call/result objects, model messages, or DB contract. The existing runtime
forwarder transports the event unchanged.
