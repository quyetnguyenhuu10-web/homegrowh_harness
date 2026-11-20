# Slice 3A — Private local HTTP ingress

## Owner and trust boundary

- This server listener lives only in server/src/private_http.public.ts and binds
  the literal IPv4 loopback address 127.0.0.1. The URL returned to its caller
  is constructed from the bound socket address, never the HTTP Host header.
- Only the server application supplies authenticate/submit/receipt callbacks.
  The HTTP layer never accepts a principal, backend ID, priority, owner, or
  route from wire JSON. The authentication callback owns token verification
  (use timingSafeEqual against its trusted secret).
- The POST body is exactly {requestId,command}; only cancel, pause, and
  edit_draft commands have schema support. This layer is an HTTP-to-port adapter,
  not a Session/backend/SSE owner. Success means only the return value of the
  injected submit callback; no stopped/paused/finalized state is manufactured.
- Optional GET /v1/receipts/:requestId uses an authenticated, per-principal
  admission index in this process and calls the configured receipt callback
  with the principal. It never returns success for an absent receipt. The
  callback remains the authoritative owner and MUST enforce persistent
  per-user/tenant authorization itself. This index is not durable; after a
  listener restart old IDs return 404 until an owner-scoped API is integrated.

## Verification

1. Start/close on port 0, verify only 127.0.0.1 binding and fixed health body.
2. POST signed Bearer principal, exact accepted command shape and reject
   unrecognized fields or unauthenticated access without invoking submit.
3. Reject Origin, forged Host, unsupported content type, oversized payload,
   malformed/invalid UTF-8 JSON, unknown path, invalid HTTP method.
4. Receipt cannot be requested without bearer or from an unrecognized owner;
   missing callback/result does not produce success. Never retry submit.
5. Exercise at least 100 simultaneous real HTTP requests with distinct IDs
   and verify request/response identity and no silent loss.
6. Run Node 24 TypeScript typecheck/build, focused tests, scoped oxlint and
   architecture source-boundary gate without editing the checker.

## Known non-goals

No public LAN/Internet binding, TLS/OAuth, cross-origin browser access,
device pairing, real Backend SSE, session owner registry, write retry, global
rate limits, durable HTTP receipt-index or Host Desktop changes. Failure from
submit/receipt is not interpreted as business rejection and cannot become a
fabricated backend success.

## Verification evidence — 2026-11-19

- Node 24 npm --prefix server run typecheck: PASS.
- Node 24 npm --prefix server run build: PASS.
- node --test server/tests/private-http.test.mjs: **13/13 PASS**, including
  real loopback socket start/close, request schema/auth/owner-scope, true
  forged-Host wire request, overlimit Content-Length and chunked requests,
  confidential error surfaces, and 128 concurrent accepted commands.
- npm --prefix server test: **14/14 PASS**, including independently owned
  server composition integration test.
- npx --no-install oxlint server/src/private_http.public.ts
  server/tests/private-http.test.mjs: **0 warnings/errors**.
- Repository node scripts/architecture/check_source_boundaries.mjs: **FAIL
  with three SOURCE_ROLE_BOUNDARY findings outside 3A ownership**. All three
  are in server/src/main.ts lines 4–6, where an entrypoint classified as
  leaf imports app.public.ts, config.public.ts, private_http.public.ts.
  The 3A public module itself has no reported violation. Prime/3B owner must
  resolve these without weakening the source gate.

**Cập nhật nghiệm thu sau khi tích hợp 3B/3C:** Prime đã đưa CLI sang owner riêng `server/runner/src/main.public.ts` và public package exports, **không thay checker**. Gate toàn repo hiện **PASS 0 violations**; `npm --prefix server test` **21/21 PASS** (13 HTTP tests + 6 App tests + 2 integration/boot tests). Khối cảnh lỗi gate kể trên chỉ là kết quả trung gian, **không còn là lỗi hiện tại**.

### Important security/availability limitation

The optional receipt GET path only accepts request IDs registered by an
authenticated local POST in the current listener lifetime, and passes the
original immutable {requestId, conversationId, method} scope to its injected
callback as a third argument. The application callback **must independently
enforce persistent owner authorization**; the volatile index is not itself a
durable ACL or an exactly-once ledger. After restart, prior GET receipt IDs
return 404 until a future durable owner-scoped protocol is implemented. Exact
duplicate POSTs still reach the backend application for its existing durable
deduplication policy; a conflicting same-principal ID/body is rejected 409.
