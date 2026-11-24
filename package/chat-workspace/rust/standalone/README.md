# Standalone Rust Chat backend

The Rust crate has its own manifest, lockfile, Rust source, and compile-time
assets. Copy the crate (excluding target) to a clean repository and build
`cargo build --locked --release --manifest-path rust/Cargo.toml --target-dir target`.
No Root, Desktop or TypeScript source is required.

For a separate installation, copy the contents of this standalone directory to
an absolute installation directory, and place the resulting executable there.
Provision the real Native multi-call executable and its runtime dependencies
under native/ (see runtimev2.toml). Native tool-host scripts and Node used by
Native tools are explicit external runtime dependencies, not a Chat backend
sidecar. Adjust all native locators and permission roots to the deployment.
The optional renderer assets, if desired, are separately deployed under
plugins/chat-workspace/dist/desktop; HTTP backend APIs do not require them.
Do not copy production storage, credentials or settings. Edit settings.toml
to select an actual provisioned model/credential; the example is nonfunctional
for Send until configured. The model/protocol/tool assets in this installation
are Chat-local copies; configure matching public policies on Root independently.

PowerShell (from an empty working directory):

```powershell
$env:HH_CHAT_APP_ROOT = 'D:/isolated-chat/install'
$env:HH_CHAT_INITIAL_REPOSITORY = 'D:/isolated-chat/empty-workspace'
$env:HH_ROOT_API_TOKEN = '<token issued by Root>'
& "$env:HH_CHAT_APP_ROOT/hh-chat-backend.exe" --root-url http://127.0.0.1:8080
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

History is requested through Root's bounded SSE range API. Chat owns the
viewport: 30 durable event records per request, at most two retained ranges
(90 projected rows per range including file changes), and a 60-row live
overlay, with a 240-row overall viewport budget. Older/newer requests use
Root-issued exclusive boundaries; initial open uses the latest selector.
After live-overlay overflow, a durable Send seal triggers a bounded latest
refresh. There is no whole-history replay fallback. Root must support the
range and indexed tool-snapshot lookup APIs; legacy histories with missing
correlation indexes require Root's explicit migration before cross-range
tool restoration. Other cross-range context (user, duration, retry,
retraction and terminal) is not yet fully restored; exact live ordering
before seal and detached-view convergence still require verification.
