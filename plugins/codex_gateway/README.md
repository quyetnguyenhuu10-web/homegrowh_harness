# Codex account extension

The extension owns the local encrypted OAuth vault, account selection, OAuth login, quota and model registration. Inference belongs to the independent Rust `vendor-backend`; the extension does not bind port 20128, run TypeScript inference, or open the Session Backend database.

## Account panel

Open **OpenAI Codex** → **Thêm tài khoản** to add an account through browser OAuth. Homegrowh prepares the existing Native credential if needed. After signing in, refresh the account list and **Chọn tài khoản** to use that account. OAuth registration alone never selects it. **Bỏ chọn** retains its encrypted login, while **Xóa** requires confirmation and removes only that account. No automatic account switching or quota routing takes place.

The existing panel layout is unchanged. On mount it reads each account's quota sequentially, including unselected accounts. Cards display the windows actually returned by OpenAI. The active account's quota refreshes every 60 seconds while the panel is mounted, and stops after clearing selection or disposing the panel. **Làm mới** reloads the account list; **Đọc lại quota** and **Đọc lại tất cả hạn mức** explicitly request quota. These operations do not send inference prompts. Reset credits use the existing WHAM account-specific API and are not automatically retried.

## Independent Vendor

The normal Homegrowh launcher starts the Rust Vendor before the account service. For a separate deployment, configure Vendor using its own `vendor-backend/vendor.toml` (or a supplied config), storage database and cache key. Vendor requires a separate `HH_VENDOR_CONTROL_GRANT`. Configure the extension process with:

- `HH_VENDOR_URL`: absolute Vendor base URL; local default deployment uses `http://127.0.0.1:20128`. Remote deployment uses HTTPS with a trusted certificate.
- `HH_VENDOR_CONTROL_GRANT`: the same independent control grant, never the Native credential.

At account-service startup the extension submits `PUT /v1/native-auth` with `{key_sha256}` (lowercase SHA-256 hex of the Native key), authenticated by the control grant. Only after the accepted receipt does it send `PUT /v1/authorization` with `{access_token,account_id,expires_at_ms}`, or `DELETE /v1/authorization` if no account is selected. Selection, clearing, removal and token refresh synchronize the grant. Refresh tokens and the encrypted vault stay in the extension. Expiry refresh uses a one-shot timer. If a separately managed Vendor restarts, restart the account service to re-register its in-memory verifier and authorization.

The model catalog publishes `HH_VENDOR_URL/v1/responses` (default local endpoint `http://127.0.0.1:20128/v1/responses`) and the unchanged Native credential ID `codex-gateway/local`. The Native runtime authenticates inference with that existing credential. Vendor owns HTTP/SSE inference and its independent cache database; no extension callback is required during inference.

## Standalone account service CLI

See [START_HERE.md](./START_HERE.md) for commands. The CLI is an alternative owner of the local account service, not a launcher for Vendor. Start Vendor separately, set both Vendor environment variables, and do not run the CLI concurrently with the Desktop extension against the same encrypted vault. The CLI restores a saved selection, optionally opens an OAuth login URL with `--login`, and remains active until Ctrl+C. New OAuth registrations remain unselected; use the Desktop panel for selection after stopping the CLI. The CLI never creates a TypeScript inference listener.

The Native credential is stored at `%USERPROFILE%\.homegrowh\codex-gateway\local_key.dpapi` by default. Keep the existing key: it also protects the OAuth vault. `CODEX_GATEWAY_DATA_DIR` can specify a separate test vault. Do not put OAuth credentials or the Native key into Vendor's TOML.

## Development

```powershell
npm --prefix plugins/codex_gateway run build
npm --prefix plugins/codex_gateway run typecheck
node --test plugins/codex_gateway/tests/vendor-account-service.test.mjs plugins/codex_gateway/tests/connect-panel.test.mjs plugins/codex_gateway/tests/embedded-bootstrap.test.mjs plugins/codex_gateway/tests/usage-panel.test.mjs
```

The old TypeScript inference factory remains only as an explicitly ephemeral-port test fixture. It is not the production entrypoint or a fallback. Its cache/WebSocket tests describe the historical implementation, not the supported production Rust Vendor feature set. Use mocks and isolated data directories for tests; do not use the real vault or production provider for routine verification.