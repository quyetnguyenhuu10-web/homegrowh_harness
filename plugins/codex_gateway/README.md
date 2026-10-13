# Codex OAuth gateway plugin for HH

Standalone opt-in plugin exposing a single localhost Responses endpoint and a
single shared local API key. Plugin owns OAuth login, refresh and request shaping;
HH owns its existing Session, Responses protocol parsing, tools and database.

## Startup

Run from the repository root. First generate a random key:

~~~powershell
node plugins/codex_gateway/src/cli.mjs --generate-key
~~~

Set CODEX_GATEWAY_API_KEY to that generated value in the terminal running the
gateway. Do not commit it or include it in command-line arguments.
Read-Host avoids recording the actual key in PowerShell command history.

On Windows, a key synchronized by the local setup is also saved in
`%USERPROFILE%\.homegrowh\codex-gateway\local_key.dpapi`, protected with
Windows DPAPI (CurrentUser). Subsequent CLI starts automatically read this
key, instead of requiring a new environment variable each time. The same
value is stored under HH's `codex-gateway/local` credential signature.
The DPAPI key takes precedence over a stale environment variable.

To rotate a lost key on Windows and synchronize the HH credential, stop the
gateway and run `node plugins/codex_gateway/src/setup-local-key.mjs --rotate`.
This securely generates one new random key, archives the previously encrypted
OAuth file, stores the key through DPAPI and Windows Credential Manager, and
verifies a DPAPI read. Restart the gateway normally; because the previous
OAuth credentials were protected by the old key, sign in again.

~~~powershell
$env:CODEX_GATEWAY_API_KEY = Read-Host "Gateway API key"
node plugins/codex_gateway/src/cli.mjs
~~~

On the first launch, open the OAuth URL printed by the gateway and complete
the ChatGPT login in your browser. Callback: http://localhost:1455/auth/callback.
Subsequent launches reuse locally encrypted OAuth credentials. Pass --login
to start a new OAuth login.

## HH configuration

Codex LLM models from the 9Router registry (21 entries as of 2026-10-11)
are included in configs/settings.toml and share the same endpoint and
credential:

~~~toml
[[model]]
active_endpoint = "http://127.0.0.1:20128/v1/responses"
model_id = "codex/gpt-5.6-sol"
name = "Codex Gateway - GPT-5.6 Sol"
credential_id = "codex-gateway/local"
reasoning_effort = "medium"
include_thinking_in_history = true
context_limit = 1050000
compact_threshold = 840000
compaction_prompt_path = "D:/homegrowh_harness/COMPACTION.md"
~~~

Use HH's existing credential setup to enter the SAME CODEX_GATEWAY_API_KEY
for signature codex-gateway/local. HH sends its credential value directly as
Authorization; the gateway accepts both the bare key and Bearer-prefixed key.
Never put the OAuth access token or refresh token into HH settings.

The codex/ prefix is an HH-local model alias, removed by this gateway before
the upstream request. Virtual [1m] and -review suffixes map to the registry's
base upstream model; codex-auto-review is sent unchanged. Extended context and
review quotas are subject to upstream account capabilities. Context limits in
settings are local compaction estimates, not a promise of server-side capacity.
The 10 image model entries in the 9Router registry are not HH chat models and
are deliberately omitted until HH has a separate image generation API.

The gateway process must be running when HH sends requests. This plugin does
not modify the host to start it automatically. Its manifest declares start,
begin_login, status, stop and get_error using the standard HH plugin contract.

## Security

- Binds only to 127.0.0.1, requires local API key, rejects browser Origin
  headers, imposes request size limit, and forwards only /v1/responses to
  a fixed upstream URL.
- OAuth credentials are AES-256-GCM encrypted at rest using a key derived
  from the single API key. Changing that API key makes saved OAuth credentials
  unreadable. Local login state expires after five minutes.
- Rotated refresh tokens are atomically persisted; concurrent refresh is
  serialized. No retry of model requests or tool execution in the plugin.
- In-memory OAuth credentials can still be accessed by code running under
  the same OS user. Keep the API key private and protect the local user profile.

The gateway supports both ordinary Responses and the Responses Lite developer
input prefix used by gpt-6.1-sol, gpt-6-sol, and gpt-6-luna models (including
their extended-context aliases). This follows 9Router's documented-in-code
transport convention, but has only been verified with mocked upstream tests.
Codex OAuth is an undocumented service backend; 9Router conventions can change
or stop working.
Honor the relevant account permissions and terms.

## Tests

~~~powershell
node --test plugins/codex_gateway/tests/*.test.mjs
~~~

Mock upstream tests do not perform a real OAuth login or paid model call.
