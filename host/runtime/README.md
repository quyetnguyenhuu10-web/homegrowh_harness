# Rust Host Runtime

The Rust Host is a process launcher and HTTP router. Every extension is an
independent HTTP application. The only common extension routes are:

- GET /extensions — ask running children GET /info, return [{id,title,icon}].
  The id comes from the process locator; the child supplies the other fields.
- POST /extensions/open — accept {id,...context}, forward context to that
  child's POST /open, return {url}. Desktop embeds the complete URL.

The routes use the existing Desktop bearer grant on the loopback Host
listener. Success is raw JSON; errors use the repository HHError envelope.
The runtime has no plugin manifest, capability registry, instance leases,
artifact publication, or framed request pipe. It starts the known applications
from their direct-entry.mjs locations; each writes one private JSON ready line
{origin:"http://127.0.0.1:<port>"}. Stdin EOF is lifecycle-only. Rust waits for
child exit and owns OS process-tree cleanup. No background polling or retry.

Workspace entry/chat requests, provider model registration and vendor
conversation operations remain distinct business calls on /v1/host/request.
Codex and Antigravity provide their own GET /models. The existing Workspace
agent /extension-control endpoint is a separate approved build/deploy business
adapter: list uses live info, deploy builds a known source package and optionally
restarts its process. There is no published catalog or persisted install
revision. The --profile argument is accepted for launcher compatibility only.

Verification:

```powershell
cargo test --locked --offline -j 1 --manifest-path host/runtime/Cargo.toml
cargo build --locked --offline -j 1 --manifest-path host/runtime/Cargo.toml
node --test host/runtime/test/direct-runtime.test.mjs
```

The executable integration test uses independent HTTP fixture children and a
mock Workspace, not an actual Desktop or provider. Actual application and
installer smoke tests are separate.
