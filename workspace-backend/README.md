# Workspace Backend (formerly Chat)

Owns conversation interaction, model selection, repository state, tool
execution and presentation. Consumes Session Backend through public HTTP/SSE.

This is the independently buildable Chat backend owner. Copy this entire
directory (excluding generated targets and deployment data) into a fresh
repository; no Root, Native source, TypeScript backend or Desktop build is
required to compile it.

```sh
cargo build --locked --release
cargo test --locked --release
```

The installation template is in [standalone/](standalone/README.md). Deploy
the binary, Chat-local configuration and assets, and explicitly provision the
compatible public Native artifact. Set the absolute `HH_CHAT_APP_ROOT` and
pass `--root-url` for the public Root HTTP/SSE API. A renderer is an optional
separate delivery, selected by `HH_CHAT_RENDERER_ASSETS`.

The monorepo's existing TypeScript UI/SDK packages and Native source remain
separate deliverables during the backend migration. They are not dependencies
of this Cargo package. Do not add sibling path dependencies or TS fallbacks.
