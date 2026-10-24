# ChatGPT subscription plugin (official Sign in with ChatGPT)

> **Not the normal ChatGPT web conversation/Instant/Think experience.**
> This optional adapter spends the ChatGPT **Work/Codex app-sharing** quota via
> Responses. It cannot access chatgpt.com conversations or its ordinary chat
> message allowance. It is deliberately **not** registered in settings.toml;
> the original request was for regular consumer ChatGPT instead.

Independent Homegrowth Harness provider adapter. It does NOT use Codex OAuth,
9Router, the Codex gateway plugin, or a ChatGPT web cookie. Its OAuth scope is
`chatgpt.tokens.use.direct` and inference goes to `https://api.openai.com/v1/responses`.

## Windows setup (one-time)

From repo root, run:

```powershell
node plugins/chatgpt/src/setup.mjs
node plugins/chatgpt/src/cli.mjs
```

The first command generates a random local proxy key, stores it under the
Windows user's DPAPI encryption, and synchronizes it with Harness credential
signature `chatgpt/local` through the native credential executable. **No secret
is printed.** Repeating setup reuses the existing key. The second command starts
the localhost service and prints the first-login authorization URL. Open that
URL, consent to ChatGPT plan usage, and leave the CLI running while using HH.
To reauthorize: `node plugins/chatgpt/src/cli.mjs --login`.

If the callback browser cannot reach the local port, the `submit_callback`
plugin API (id 6) accepts the *full* final redirect URL, including state; there
is no unsafe bare-code fallback. Callback URI uses `127.0.0.1` (not localhost).

The optional Responses endpoint is `http://127.0.0.1:20129/v1/responses`.
This app-sharing integration is not automatically registered as a ChatGPT web
model. `/v1/models` reflects the actual entitled models if you opt into it.

## Architecture and security

- All network and authentication logic belongs to this plugin, not Session V2.
- Plugin accepts only loopback HTTP clients carrying the local proxy key;
  browser Origin requests are refused. Upstream destination is fixed.
- ChatGPT OAuth uses PKCE, state, nonce and issued dynamic client ID retained
  across refresh; grants without `chatgpt.tokens.use.direct` are rejected.
- Tokens are saved encrypted at rest under `%USERPROFILE%\.homegrowh\chatgpt`
  by Windows DPAPI CurrentUser. The plugin fails closed on non-Windows hosts.
- Runtime supports only one account and one login attempt at once. The gateway
  controls HTTP request abort/stream lifecycle but never executes tools.
- The provider call requires `stream:true`, `store:false`, forwards original
  function-call and encrypted reasoning output, and does not report a premature
  SSE close as a success. Account plan-usage errors are forwarded to Harness.
- `get_error` reports HHError's six fields; OAuth tokens and gateway secrets are
  not stored in Session DB, config or console output.

## Verification

```powershell
node --test plugins/chatgpt/tests/*.test.mjs
npm run verify:quick
npm run verify:semantic
```

Offline tests mock token exchange/Responses, **not** a live ChatGPT login. Live
model access depends on your account's consent/eligibility and server health;
OpenAI's preview plan-usage route has had HTTP 520 reports. This adapter does
not silently fall back to billed OpenAI API or an undocumented Codex backend.

Reference implementation: https://github.com/ckanner/dsh-plugin-chatgpt (MIT).
Official flow: https://developers.openai.com/siwc/token-sharing-open-source
