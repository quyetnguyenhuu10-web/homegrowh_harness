# Native MCP (standalone plugin)

This directory is a **separate MCP server**. It does not modify or import Chat
Workspace, the Desktop app, ChatGPT Web, or the private Session V2 dispatcher.
Its external MCP `tools/list` publishes exactly two tools:

- `ToolCatalog({action:"list_native"})` / `ToolCatalog({action:"native",group:"standard"|"computer_use"})`
- `ToolCatalog({action:"list_mcp"})` / `ToolCatalog({action:"mcp",servers:["id"]})`
- `Execute({statusMessage:"Checking the relevant source files",calls:[{id,tool,data},...]})` runs the native tool or the selected
  downstream MCP tool under a namespaced alias such as `mcp__example__echo`.
  `statusMessage` is a **required** top-level user-facing activity update for new calls (maximum 500
  characters), not a permission grant and not part of any child's `data`.
  Reuse the **exact same statusMessage** on successive Execute batches continuing
  the same activity. The UI merges equal messages into one header; do not
  invent different phrasings per batch. Change it only when the activity changes.
  Persisted older Session DB tool snapshots without reason are still read by
  the Chat presentation's legacy path; they are not revalidated or reexecuted.

There are no provider turn tokens, model registration, image-modality switches,
or direct child tools in the public catalog. In particular, **extension tools
are excluded**. Image results are sent as native MCP `image` content blocks
with MIME type and base64 data, not as model-specific data URLs.

## Forked model-facing tool text

`src/model_text.shared_leaf.ts` is an **independent TypeScript fork of the
deterministic projection semantics** in Session V2's `model_text` directory
(`format_result.cpp`, `mcp.cpp`, `ToolCatalog.cpp`, and its public dispatcher).
It does not import that directory, ChatGPT Web, or Session V2's model protocol.
The fork covers authoritative native `modelText`, partial failures with
`HHError.data[].modelText`, nested six-field HHError causes, native text/output,
ToolCatalog definitions, MCP XML boundaries and escaping, plus the ordered
`[child-id] tool-name` headers for all Execute children. JSON-looking strings
inside downstream MCP text parts remain opaque; they are **not parsed again**.

The MCP server returns model-ready text in `content[0].text`; original child
records are independently projected into `structuredContent.results`, and
`structuredContent.modelText` matches that text. No original result is mutated.
Image bytes are never serialized into model text or `structuredContent`: actual
images remain separate MCP `image` content blocks. This contract applies to
both stdio and loopback HTTP without any model, Session V2 or provider turn.

## Desktop extension (Native MCP 0.2)

Native MCP also provides a process-isolated Desktop extension with a retained
Vietnamese panel. Build with `npm run build`, then publish/install through
Host `ExtensionDeploy({extensionId:"native-mcp",install:true})` approval.

- Explicit **Bật kết nối / Tắt kết nối** uses the existing tunnel and saved
  credential; opening the panel never starts a server or reads a credential.
- **Thêm repo / Xóa / Dùng repo này** manages up to 100 existing, non-root
  directories. Removing a record never deletes repository files. One repo is
  active per tunnel; stop the connection before switching/removing that repo.
- No permission editor or permission-update API exists. `config.toml` and its
  permissions/downstream peers remain unchanged. On enable, the backend writes
  `extension.runtime.toml` with the selected workspace and the original policy.
- Profiles persist in `extension.repositories.json` inside this plugin. Missing
  state initializes from the original config; corrupt state fails without repair.
- Closing/switching panels retains the connection. Uninstall explicitly stops
  the native alias and retains configuration/profiles. Backend exit stops only a
  connection actually started by this backend, not an observed external runtime.
- Existing standalone connections are identified in the panel; stop then enable
  to apply the selected repo. No automatic reconnect or rollback/start fallback.
- Management HTTP is loopback-only with a per-instance 256-bit capability URL,
  exact renderer Origin, JSON-only POST, bounded bodies and serialized commands.
  Credential material is never returned to the panel.

Run `npm run test:extension` for profile/lifecycle/HTTP-negative tests; the HTTP
checks need host loopback permission. The standalone CLI remains available.

## Configuration / ownership

Edit `config.toml` before startup. The config chooses the workspace, one of
the four app filesystem modes (`workspace_rw_deny`, `workspace_rw_ask`,
`workspace_rw_auto`, `workspace_ro_ask`), `read_only`,
`network_access`, `host_loopback`, RX roots and downstream `mcpServers`.
A downstream server with `connected = true` is connected on startup, not
when the model requests a catalog. Each loaded tool has a namespaced alias.
Catalog replies never connect a new server or bypass tool permissions.

Dynamic write grants use MCP `elicitation/create` and require an **explicit
client capability and positive user response** in ask modes. Without these,
the request is denied. The native runner validates each new grant using
`account_sandbox::grant_write`, then includes it only in **subsequent**
sandbox launches. TOML-selected `workspace_rw_auto` uses the same native
validation without elicitation. No model argument directly broadens the native
filesystem policy. If account sandbox fails to launch, execution fails closed:
there is **no unrestricted fallback**.

The plugin's C++ runner composes the public `lib/account_sandbox` API
(`configure_filesystem_permissions`, `grant_write`, `run_native`). Its
Node parent owns MCP protocol, routing and tool state. Ordinary TS tools run
the compiled `tool_host_operation.public.js` as a sandboxed Node child; `edit_file` uses
a separate sandboxed edit worker. Terminal uses a native PSEC ConPTY callback
broker for PTY mode or a native PSEC one-shot command for pipe mode. Downstream
stdio MCP children and the downstream HTTP transport worker are also spawned
through the native PSEC process, keeping network policy at the OS boundary.

Computer Use runs in a **separate plugin-owned persistent native resident**,
`native-mcp-computer.exe`, built from the existing Computer Use V2 native
implementation and the public `lib/computer_use_v2` and `lib/message_hub`
libraries. It does not invoke Session V2, use a Session database, or depend on
a model. It uses the resident-channel Message Hub protocol and CBOR
correlation; the MCP client exposes `ComputerRegisterSession`, all 20
inspection/interaction tools and `ComputerCancelSession` **inside Execute**
only. Only one desktop resident is owned at a time, and concurrent calls are
serialized in request order. Cancellation closes the graphical overlay and
restores the cursor theme before the normal resident teardown.

As in the existing Session Computer Use design, this resident must run in the
interactive desktop to inspect windows and inject user-approved UI actions.
It is *not* an unrestricted replacement for filesystem/terminal tools: those
still execute under `lib/account_sandbox` according to TOML permissions.
This plugin has its own process lifecycle and never starts the Desktop app.

ConPTY additionally needs a **trusted terminal launcher outside the writable
workspace**. Configure `server.native_terminal_launcher` to an installed
`hh_native_terminal_launcher_v1.exe` built from `lib/account_sandbox`, or use
the installed Homegrowh Harness multi-call launcher when present. By default,
the broker looks for the latter under `%LOCALAPPDATA%/Programs/Homegrowh
Harness/bin`. `account_sandbox` rejects launchers inside writable workspaces;
no override or unsandboxed terminal path is provided.

## Build and start

Windows, Node 24+, MSVC 2019 / Windows SDK, and the root's pinned
`nlohmann_json` source are required:

```powershell
cmake -S plugins/native-mcp/native -B .verify-audit/native-mcp-build -G "Visual Studio 16 2019" -A x64
cmake --build .verify-audit/native-mcp-build --config Release --target native_mcp_runner native_mcp_computer native_mcp_tunnel_secret
node plugins/native-mcp/src/server.public.ts --config plugins/native-mcp/config.toml
```

The native executables stay in `plugins/native-mcp/`, with copied
`computer_use_overlay/` and `cursors/` resources. Configure
`server.computer_executable` if the resident is installed elsewhere.
Set `server.transport = "stdio"` for ordinary MCP clients. For HTTP,
set `transport = "http"`, configure `http_port`, and set
`HH_NATIVE_MCP_HTTP_TOKEN` to a random 40–128 character string. The MCP
endpoint then binds **only** to `127.0.0.1`, using a secret URL path
`/mcp/<token>`. A user-owned authenticated TLS reverse proxy/tunnel is
required for remote clients such as ChatGPT Web; the plugin does not invent
or manage a public tunnel ID. HTTP has an SSE subscription for server-initiated
elicitation and tool-catalog notifications.

## Reuse the existing ChatGPT Web tunnel (separate launcher)

`configs/mcp.toml` belongs exclusively to the Harness **app MCP registry**.
Do not put the OpenAI tunnel ID, runtime key or native MCP startup in that file.

`plugins/native-mcp/tunnel.toml` configures the **standalone tunnel launcher**:

```toml
[tunnel]
tunnel_id = "tunnel_6ad6bb59c4dc8191b298f0effac00a6d"
credential_signature = "hh/chatgpt_web"
source_alias = "homegrowh-harness-web"
alias = "homegrowh-native-mcp"
server_config = "config.toml"
credential_helper = "native-mcp-tunnel-secret.exe"
```

`tunnel_id` identifies the remote OpenAI tunnel; `credential_signature` is
passed to public `lib/secrets::resolve_secure` to retrieve the runtime key
from Windows Credential Manager. The stored value can be a raw runtime key or
the ChatGPT Web structured `{version,apiKey,tunnelId}` record. Neither the key
nor the credential contents are stored in TOML. `source_alias` optionally
identifies the already registered ChatGPT Web local runtime
(`homegrowh-harness-web`) to stop before connecting, while `alias` is the
separate native runtime (`homegrowh-native-mcp`). At startup, this launcher:

1. Reads the exact tunnel ID and credential signature from this TOML; refuses
   any conflicting local alias (never creates a new tunnel ID).
2. Retrieves the saved OpenAI runtime key using the plugin's own native
   `native-mcp-tunnel-secret.exe` linked to public `lib/secrets`, checking the
   stored tunnel ID as well when the selected credential is a structured record.
3. Materializes a **one-shot owner-only file**, validates its stored tunnel ID,
   stops the old ChatGPT Web runtime if it is running, then connects a distinct
   native alias using official `tunnel-client` and its `--mcp-command` pointing
   directly to this plugin's `server.public.ts` and `config.toml`.
4. Verifies `running`, `healthy` and `ready`, then deletes the temporary key
   file. Only **ToolCatalog** and **Execute** are visible to ChatGPT.

Execute from the repository root:

```powershell
node plugins/native-mcp/src/tunnel.ts status --config plugins/native-mcp/tunnel.toml
node plugins/native-mcp/src/tunnel.ts start  --config plugins/native-mcp/tunnel.toml
node plugins/native-mcp/src/tunnel.ts status --config plugins/native-mcp/tunnel.toml
# To disconnect just the native MCP tunnel:
node plugins/native-mcp/src/tunnel.ts stop   --config plugins/native-mcp/tunnel.toml
```

The old ChatGPT Web backend/browser can remain installed, but its **MCP tunnel
runtime is stopped**. Do not press its old Connect button again while native
MCP owns the tunnel. Its saved credentials are **not deleted** and its files are
not modified. The custom MCP entry in ChatGPT may need its tool list refreshed
after the switch. No API key belongs in either TOML, command-line arguments, or
logs. The native alias deliberately differs from the old one so the old setup
panel cannot falsely report that its own runtime is connected.

## Verification and current limitations

```powershell
node --test plugins/native-mcp/tests/contract.test.mjs
node --test plugins/native-mcp/tests/computer.test.mjs
node --test plugins/native-mcp/tests/bridge.test.mjs
node --test plugins/native-mcp/tests/tunnel.test.mjs
```

The bridge suite runs **actual PSEC tools**, including file reads, valid PNG
media, and a downstream MCP subprocess. The Computer Use suite checks
CBOR/Message Hub frames, FIFO and six-field errors using its real native
resident **without** changing the desktop. To opt in to testing the real
overlay/cursor, enable `HH_NATIVE_MCP_COMPUTER_GUI_TEST=1` before running
the Computer Use suite. Enable `HH_NATIVE_MCP_HTTP_TEST=1` to include the
loopback HTTP test. Both opt-in tests passed from a top-level host process.
Inside an existing Session V2 PSEC, native nested PSEC and HTTP loopback may
be denied by OS policy. This is **not** bypassed with an unsandboxed fallback.

TCP/HTTPS tunneling and the host approval UI remain the external MCP client's
responsibility. No application source, Session implementation, source checker,
gate baseline, or pre-existing registered gate test is changed.
