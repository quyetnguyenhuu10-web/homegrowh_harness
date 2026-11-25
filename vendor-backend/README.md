# HH Vendor Backend (Rust)

Standalone project. It has no path dependencies on Session Backend, Workspace Backend, Native, or Extension. It does not open their databases. Inference is HTTP/SSE at `/v1/responses`, with Codex-specific request shaping, upstream routing, and streaming response forwarding. The Extension remains the owner of OAuth, account vault, account selection and refresh.

## Build and local launch

```powershell
cargo build --locked --release --manifest-path vendor-backend/Cargo.toml
npm --prefix plugins/codex_gateway run build
npm run start:all
```

The supervisor starts this executable before the local Session/Workspace/Desktop stack, supplies a separate random control grant over its private stdin, and passes the Vendor origin and control grant to Desktop. It does not supply the Extension vault key to Vendor. When the Codex extension is registered, its account service provisions the native key verifier and publishes the selected authorization. Closing the panel does not stop this service. Isolated Root/Chat launcher checks do not start Vendor or touch account data.

## Standalone configuration

`vendor.toml` is the complete owner-local configuration. Relative paths resolve against the TOML directory. `storage.database_path` and `storage.cache_key_path` must be located in a private Vendor-owned directory. The cache key must be backed up with the database; keep the directory restricted to the service OS identity. The database contains encrypted provider turn-routing tokens, not OAuth access/refresh tokens, account records, selection or Native history. Legacy `codex-cache.sqlite` in Session conversation directories is not read or migrated automatically.

Start an independently deployed binary with a distinct, securely provisioned `HH_VENDOR_CONTROL_GRANT` (at least 32 characters), then invoke `hh-vendor-backend --config /path/to/vendor.toml`. The launcher may also use `--supervised` with one JSON startup record on stdin and EOF for shutdown. Non-loopback listeners require both `server.tls_cert` and `server.tls_key`; deploy a certificate trusted by Native and the Extension. Set the Desktop extension's `HH_VENDOR_URL` to the Vendor HTTPS origin and configure the same control grant there. For a remote Native, configure its model endpoint and native credential separately; localhost is not a remote address. Do not expose the control grant to Renderer or Session/Workspace services.

## HTTP contract

| Method | Path | Authentication / meaning |
| --- | --- | --- |
| GET | `/health` | Process readiness only, not proof of upstream access |
| PUT | `/v1/native-auth` | Control grant; `{key_sha256}` lowercase SHA-256 verifier of the Native gateway key |
| PUT | `/v1/authorization` | Control grant; `{access_token, account_id, expires_at_ms}` authorization supplied by Extension |
| DELETE | `/v1/authorization` | Control grant; clear the current authorization |
| POST | `/v1/responses` | Existing Native gateway key; existing Responses payload and SSE |

Control mutations acknowledge `{value:{accepted:true},error:null}`. There is no account-list, login, select, quota or Session endpoint on Vendor. The authorization is held only in RAM and snapshotted per request. A selection change does not cancel an already-admitted upstream request. Provider routing state is isolated by authorization identity, conversation and Native loop; no account-to-session binding or Session lifecycle is introduced. No valid grant means an explicit error, never automatic account fallback. Refresh is the Extension's responsibility. After independent Vendor restart the Extension must re-register its verifier and publish authorization again; a live Extension can restart its account service or reselect after reconnection. If the Extension is offline, the last supplied token works only until expiry.

## Current scope

Default Codex HTTP/SSE path is implemented. The old optional WebSocket continuation mode, full legacy cache diagnostic history, and Antigravity migration are not implemented by this crate. Unsupported `codex.transport` values fail at startup; there is no TS inference fallback in the default extension path. Tests use synthetic authorization and loopback mock upstream only.

```powershell
cargo test --locked --manifest-path vendor-backend/Cargo.toml
```
