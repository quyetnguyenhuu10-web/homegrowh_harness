# Codex OAuth prompt cache across turns, Sessions and application restarts

Date: 2026-10-31. Workspace: `D:\homegrowh_harness`.
Live model used **exclusively**: `codex/gpt-5.6-luna`. Transport: local HTTP → upstream HTTP/SSE.
No other model was billed/probed by the live experiments.

## Verified findings

1. Codex's HTTP/SSE requests do not need a persistent local socket to reuse the provider's prompt cache. The actual cache is held upstream. An HTTP connection cannot guarantee a hit, and a WebSocket cannot guarantee one either.
2. The upstream Codex implementation uses stable cache affinity. Its source distinguishes the actual thread identity from the effective cache routing identity, and notes that the ChatGPT Responses backend derives affinity from `session-id`. See [Codex client source](https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs) and [Codex issue #44716](https://github.com/openai/codex/issues/44716).
3. The public OpenAI Responses API has GPT-5.6+ implicit and explicit cache breakpoints and `prompt_cache_options.ttl` modes 30m/12h; this is **not evidence** of support on the ChatGPT Codex OAuth backend. See [OpenAI documentation](https://developers.openai.com/api/docs/guides/prompt-caching).
4. **Live backend validation:** GPT-5.6 Luna **rejected** `prompt_cache_options: { ttl: '12h' }` with HTTP 400 / `prompt_cache_options is not supported on this model`. Do not enable this option automatically for this Codex route.
5. Open-source upstream reports document intermittent cache misses without any prompt change (e.g. [Codex issue #35300](https://github.com/openai/codex/issues/35300) and [issue #47885](https://github.com/openai/codex/issues/47885)). Cached-token reporting can also be accidentally lost in proxy usage normalization ([9Router issue #4444](https://github.com/decolua/9router/issues/4444)); measure `response.completed.response.usage.input_tokens_details.cached_tokens` from real SSE, not an estimated dashboard.

## Current Harness implementation inspected

- `package/chat-workspace/internal/session/src/session.public.ts` routes the original conversation ID into `bindCodexEndpoint()`. 
- `package/chat-workspace/internal/session/src/session.codex_endpoint.ts` adds `hh_conversation_id` to the protected localhost gateway endpoint.
- `plugins/codex_gateway/src/backend/gateway.mts` attaches the ID to `session_id`, `thread_id`, and `prompt_cache_key`. Its default upstream is HTTP/SSE.
- `plugins/codex_gateway/src/backend/request.mts` constructs deterministic developer/tool prefixes, canonicalizes object key order, and retains full provider reasoning/function outputs in the stateless replay.
- `plugins/codex_gateway/tests/cache-policy.test.mjs` covers byte-identical static prefixes after serialized history restoration. The local unit tests do not prove provider cache hits by themselves.

## Live repeatable test

Command (requires existing logged-in Codex gateway credentials for the current Windows user):

```powershell
node plugins/codex_gateway/tests/cache-restart-live.mjs
```

The test creates a private temporary state file, runs a 2-turn history with GPT-5.6 Luna, **shuts down that gateway process**, starts a fresh Node process which restores the full native response history, then probes an independent conversation. No OAuth secrets, response text, encrypted reasoning or raw request bodies are printed by the test; the temporary state is removed afterward.

| Run | Stage | Input | Cached | Hit rate |
|---|---|---:|---:|---:|
| 1 | Cold request | 4,510 | 0 | 0% |
| 1 | Second request, same gateway | 4,540 | 4,352 | 95.86% |
| 1 | Same conversation, new gateway process | 4,576 | 4,352 | 95.10% |
| 1 | New conversation, same textual instructions | 4,509 | 0 | 0% |
| 2 | Cold request | 4,510 | 0 | 0% |
| 2 | Second request, same gateway | 4,540 | 4,352 | 95.86% |
| 2 | Same conversation, new gateway process | 4,569 | 4,352 | 95.25% |
| 2 | New conversation, default per-conversation identity | 4,509 | 4,480 | 99.36% |
| 2 | New conversation, **experimental** shared cache identity | 4,510 | 4,352 | 96.50% |

The experimental shared-affinity test modifies outgoing request metadata **inside the benchmark's isolated HTTP fetch interception only**. Production gateway identity is unchanged. The contrasting new-conversation results demonstrate that a new thread's cache hits are not a deterministic yes/no function of its ID. A shared key is not a guaranteed solution; backend state and cache placement matter.

Tested 12h configuration separately (same GPT-5.6 Luna): upstream HTTP **400**, invalid `prompt_cache_options` parameter. This failed request did not alter production configuration.

## Regression results

```powershell
node --test plugins/codex_gateway/tests/cache-policy.test.mjs plugins/codex_gateway/tests/session_identity.test.mjs plugins/codex_gateway/tests/gateway.test.mjs plugins/codex_gateway/tests/gateway-usage.test.mjs package/chat-workspace/internal/session/tests/codex-endpoint.test.mjs
```

Result: **28 passed, 0 failed**.

Additional host and recovery tests:

- `bun test package/chat-workspace/tests/history-recovery.test.ts` → **5 passed**. Completed histories remain unchanged; incomplete tool outputs fail closed.
- With the sandbox's invalid `LOCALAPPDATA` override removed, `bun test plugins/chat-workspace/test/recent-conversation.test.ts` → **1 passed**. It really constructs, closes and reconstructs the Desktop Host and confirms that the same last-opened conversation ID is selected after restart. The initial run with a sandbox-injected nonexistent runtime path failed before this environment correction; no source change was necessary.

## Engineering decisions and limitations

- Keep per-conversation identity and stateless full-history replay. Do not merge different conversations' history or cache identities based on one cache-miss sample.
- Do not switch to WebSocket or force a new TTL simply to chase a higher cached-token percentage.
- When comparing two in-app requests, inspect **model, session ID, reasoning settings, native tool schemas, developer-prefix checksum, cache settings and raw response usage**. The existing opt-in `CODEX_GATEWAY_TRACE_CONTINUATION=1` logs a SHA-256 of static fields without prompts.
- **Application restart caveat:** The live benchmark verifies a fresh gateway **process**, provider cache reuse, and deserialized model history. The separate real Desktop Host test verifies closing/reopening its backend and selecting the identical saved conversation. These results do **not** yet constitute a single end-to-end test that closes/reopens the Electron window and sends GPT-5.6 Luna from Session V2 through its actual conversation DB. A GUI-level resumed-request test remains separate.
- The backend retains entries under its own policy; no test here asserts a cache hit after 30 minutes, 12 hours, or after arbitrary provider eviction. A high hit rate for several nearby requests is not a lifetime guarantee.
