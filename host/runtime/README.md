# Shared Host Runtime

`host/runtime` owns extension discovery, installation, plugin execution,
model registration, panel lifecycle, and agent extension control. It is a Node
process, not a Workspace or Session backend. The supervised Desktop calls
its private authenticated loopback HTTP endpoint using finite requests. Web and Mobile
send normal chat RPC/SSE directly to Workspace through the browser gateway;
only authorized vendor creation is forwarded to Host Runtime.

```powershell
npm --prefix host/runtime run build
npm --prefix host/runtime test
node scripts/start-all.mjs --mobile --lan-ip 192.168.1.204
```

Use the PC's actual private LAN address. `--web` enables Web PC;
`--with-desktop` additionally launches Electron. Closing Desktop normally
does not stop the other frontends in combined mode. Ctrl+C stops the owned
stack. Keep tokenized LAN links private: this is not an Internet-facing TLS
service.

The supervisor retains the existing Desktop profile location to preserve
installed extensions. The ordinary supervised and installed launchers use
one independent Runtime; legacy direct Desktop startup explicitly composes
the same canonical owner in-process. An unavailable configured external
Runtime is an error, never a reason to start another owner.

Web vendor account management remains Desktop-only. Each authorized panel
operation is an explicit caller request. Runtime does not track frontend
presence, attach renderers, send unsolicited UI commands or wait for UI ACKs.
Deployment returns a publication/installation receipt; the frontend decides
when to read the catalog again (for example, via its Refresh button).
Extension panel activation is a user-facing Host operation; the former
agent `ExtensionOpen` tool has been removed.
The legacy direct Runtime agent `open` route does not activate frontend UI.
Private model-registration and extension-control capabilities
are not granted to browsers. Transport closure has no panel lifecycle effect;
the Desktop explicitly requests cleanup at navigation/shutdown.

Physical isolated smoke tests (no provider inference or production data):

```powershell
node --test scripts/verification/rust-desktop-startup.test.mjs
```

## Rust migration candidate

The independent Cargo crate owns the catalog, durable extension state,
resident lifecycle, staged package deployment, model registration, renderer
panel lifecycle, request validation, and authenticated control ports. The
JavaScript execution adapter in `runtime/execution_worker.mjs` invokes the
existing plugin loader only; it does not run the TypeScript Host owner.

The normal launchers still select the existing TypeScript owner. The Rust
candidate can be selected explicitly with `node scripts/start-all.mjs --rust-host`
or in isolated frontend startup checks; there is no automatic fallback from
Rust to TypeScript.

```powershell
cargo test --locked --offline --manifest-path host/runtime/Cargo.toml
cargo build --locked --offline --manifest-path host/runtime/Cargo.toml
npm --prefix host/runtime run build
node --test host/runtime/test/*.test.mjs
$env:HH_CHECK_RUST_HOST_RUNTIME='1'
node --test scripts/verification/rust-desktop-startup.test.mjs
Remove-Item Env:HH_CHECK_RUST_HOST_RUNTIME
```

Promotion requires real shipped-extension lifecycle and release-package
verification, not merely fixture equivalence. In particular, an unresponsive
plugin may keep an accepted operation outstanding during graceful shutdown;
the shutdown-only termination policy must be settled and tested before
production cutover. Existing embedded JavaScript plugins execute in a separate
worker in the candidate, and the process adapter uses bounded JSON frames
instead of Node's advanced serialization. Verify those differences against
the real plugin contracts before removing the TypeScript reference owner.
