# Standalone Rust Chat backend

The Rust crate has its own manifest, lockfile, Rust source, and compile-time
assets. Copy the crate (excluding target) to a clean repository and build
`cargo build --locked --release --manifest-path Cargo.toml --target-dir target`.
No Root, Desktop or TypeScript source is required.

For a separate installation, copy the contents of this standalone directory to
an absolute installation directory, and place the resulting executable under
`bin/` (the default location for the external supervisor).
Provision the real Native multi-call executable and its runtime dependencies
under native/ (see runtimev2.toml). Native tool-host scripts and Node used by
Native tools are explicit external runtime dependencies, not a Chat backend
sidecar. Adjust all native locators and permission roots to the deployment.
The optional renderer assets, if desired, are separately deployed under
plugins/chat-workspace/dist/desktop, or supplied explicitly via the absolute
`HH_CHAT_RENDERER_ASSETS` locator; HTTP backend APIs do not require them.
Do not copy production storage, credentials or settings. Edit settings.toml
to select an actual provisioned model/credential; the example is nonfunctional
for Send until configured. The model/protocol/tool assets in this installation
are Chat-local copies; configure matching public policies on Root independently.

PowerShell (from an empty working directory):

```powershell
$env:HH_CHAT_APP_ROOT = 'D:/isolated-chat/install'
$env:HH_CHAT_INITIAL_REPOSITORY = 'D:/isolated-chat/empty-workspace'
$env:HH_ROOT_API_TOKEN = '<token issued by Root>'
& "$env:HH_CHAT_APP_ROOT/bin/hh-chat-backend.exe" --root-url http://127.0.0.1:8080
```

For remote deployments use the authenticated HTTPS Root origin. The listener
prints chat_control_ready with its actual local URL. Ctrl+C or supervised
stdin EOF shuts down Chat. Root is a separately managed process. Chat requires
an explicit HH_CHAT_APP_ROOT, never searches parent directories for a config,
and returns structured transport errors when Root-owned operations cannot
reach Root. Local model and preference operations do not require Root.

The Guide Tool is embedded from the crate's assets/GUIDE_TOOL.md, prepared with
the same outer-whitespace trim as the prior canonical default, and transmitted
as model.staticConfig.conversation.context_prompt for each Send; it is not read
from Root's filesystem. Updating the asset and rebuilding Chat does not require
rebuilding Root.

History is requested through Root's normalized display-row SSE range API
(`POST /v1/conversation/history/rows`). Chat owns the viewport: 120 render
rows per request and a 240-render-row window. Initial open uses the latest
selector; older/newer requests use the stable exclusive row ID boundary.
The reader validates ordinal order, row identity, snapshot position and
revision, and completion. Adjacent requests deliberately use a fresh snapshot
at the stable anchor, so concurrent mutation of retained rows is not a
snapshot-consistent read. No raw whole-history replay or reconstruction is
used by the Chat history path. Chat overlays matching local file-change rows;
local-only legacy file changes need a canonical Root placement before they
can participate in durable pagination. Active live rows remain bounded;
exact convergence across concurrent mutations and long active Sends requires
further integration verification.

Renderer page RPCs accepting SSE use ordered `page-part` frames (256 KiB
decoded payload per part) and a `page-end` byte/count proof. Renderer event
payloads over 256 KiB use the original `hh_event_fragment` envelope.
The event subscriber queue is bounded by 64 MiB of logical payload, with
at most one fragment encoded on demand per subscriber. Overflow is a
transport failure, not a successful truncated event.
