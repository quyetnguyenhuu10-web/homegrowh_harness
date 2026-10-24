# Agent extension tools: Host transport and lifecycle

The Electron Host is the catalog, installation and active extension owner. Session V2 remains the only approval owner for `ExtensionDeploy`. A model-initiated deploy must receive a positive **tool approval popup** before the Chat Workspace backend forwards its request. An HTTP body field such as `approved: true` is not accepted as a substitute.

## Trusted backend request

The Electron Host starts a private HTTP listener bound to `127.0.0.1` on an ephemeral port. It injects only into the launched Chat Workspace child:

- `HH_DESKTOP_EXTENSION_CONTROL_URL=http://127.0.0.1:<port>/extension-control`
- `HH_DESKTOP_EXTENSION_CONTROL_SECRET=<64-character random hex>`

Send `POST` with `Content-Type: application/json`, `Authorization: Bearer <secret>` and one of these payloads:

```json
{ "method": "list" }
{ "method": "deploy", "extensionId": "my-extension", "install": true }
{ "method": "deploy", "extensionId": "my-extension", "install": false }
{ "method": "open", "extensionId": "my-extension", "conversationId": "active-conversation-id" }
```

`conversationId` on `open` is optional; when supplied it must equal the renderer's active conversation. Identity is lowercase ASCII with hyphens. All responses use `{ "value": ..., "error": ... }`, with the six-field Harness error contract. Tool results should forward `error` without discarding its causes. `list` returns catalog entries including `installed`. `deploy` returns `{ extensionId, published, installed, entries }`; `open` returns `{ extensionId, opened: true }` only after the renderer's acknowledgement.

## Package layout and deployment

New extensions are created under `plugins/<extensionId>/`, with a `plugin.json`, a `package.json` containing `scripts.build`, and an `extension.toml` of version 1 containing **exactly one** `[[extension]]` with a matching `id`. The declaration uses the same schema and safety validation as `configs/extension.toml`. Both `logic = "embedded"` and `logic = "process"` remain supported. The Host checks plugin identity, capability, execution entry and built UI assets.

An approved deploy builds the package by running the fixed command `npm run build` with its working directory confined to the plugin root. A build failure returns an error while the current installed extension continues running. `install: false` only publishes the declaration and refreshes the catalog, preserving the existing running instance. With `install: true`, the Host starts and validates a separate replacement before closing the previous instance. Process-mode replacements receive a fresh Host-owned worker, and embedded-mode replacements receive a fresh module entry so Node's module cache does not keep the old build. A failed candidate validation keeps the previous instance running. A failed extension mount is an isolated tool error and never terminates the Host process.

Declarations for newly published extensions are stored atomically in the Host profile as `extensions-published.json`; installation state remains `extensions-installed.json`. The shipped `configs/extension.toml` is unchanged. Deploying an already shipped ID uses its existing declaration and also rebuilds/reloads it. `install: false` publishes a new extension without installing it; redeploying an installed extension preserves its installation. Model-provider extensions must additionally satisfy the Host's model registration authorization and may be blocked while a Session is active.

## Renderer acknowledgement

The Host sends `desktop:extension-agent-command` over its existing Electron IPC channel with a unique `requestId` and `method: "refresh" | "reload" | "open"`. The trusted preload delegates catalog state and panel activation to `createExtensionWorkspace`. Once the catalog is updated or the panel mounted, preload sends `desktop:extension-agent-ack` with that exact `requestId` and `{ value: true, error: null }`. Failures send a six-field error. The Host resolves the corresponding request only after this ACK; navigation and renderer shutdown reject pending requests. The renderer does not own installation records or tool approval.

The secret must never be copied to renderer globals, extension code, logs or tool result text. Plugin `open` continues through Host's existing manifest-based execution and panel owner; the agent endpoint only requests Host actions.
