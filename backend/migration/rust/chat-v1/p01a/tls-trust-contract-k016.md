# P01A K016 — inherited private CA trust

Status: actual Rust change source-stable; implementer Cargo and independent G5
validation pending at this handoff. K013 C002 private CA 0/1 remains historical
failure; neither the old oracle nor its evidence has been modified.

## Source and owner

Source revision `6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4`:

- `plugins/chat-workspace/scripts/root-endpoint-client.mjs:15–29` uses default
  Fetch, allows HTTPS only with the validated token, supplies the Authorization
  header, and sets redirect:error. It does not replace TLS trust or verification.
  Lines 56–67 dispatch the catalog GET through this same transport.
- `plugins/chat-workspace/scripts/workspace-endpoint-cli.mjs:20–24` takes the
  token from its inherited environment, deletes that token variable, constructs
  exactly one endpoint client before local config resolution. The same client
  is used for calls and SSE (26–59), SQLite (82–86) and images (103–114).
  No caller writes NODE_EXTRA_CA_CERTS or supplies a custom TLS verifier.
- `p01a/knowledge-v1.md:11–14,38–43` preserves authenticated HTTPS,
  transport failures, no redirect and no implicit mutation replay.
- Public transport peer remains external Root. No Root implementation inspected.

The default Node TLS trust configuration is therefore observable through the
actual production Fetch path. NODE_EXTRA_CA_CERTS is an inherited launch
input, not a new Chat protocol field or a caller-supplied per-request override.

## Actual local Node probe

Node v24.19.0, Windows, loopback HTTPS server, ephemeral RSA self-signed
certificate with SAN IP:127.0.0.1. OpenSSL executable from Git for Windows
generated the fixture using `req -x509 -newkey rsa:2048 -nodes -days 2
-subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -addext
basicConstraints=critical,CA:TRUE`. The Node server returned the observed
Authorization header. Each case started a fresh Node child with a separately
controlled environment, then called native `fetch` with the Bearer header.
The child reported `tls.getCACertificates("extra").length`,
`tls.getCACertificates("default").length`, and the actual Fetch outcome
(error cause code or verified header on success). No real Root or external
network was used.

Actual observed output (all children exit 0 after reporting):

| Launch input | Extra / default count | Actual Fetch | Warning |
|---|---:|---|---|
| Unset | 0 / 120 | DEPTH_ZERO_SELF_SIGNED_CERT | None |
| Valid PEM | 1 / 121 | Success, Authorization matched | None |
| Missing file | 0 / 120 | DEPTH_ZERO_SELF_SIGNED_CERT | Ignoring extra certs; no such file |
| Plain text (no PEM block) | 0 / 120 | DEPTH_ZERO_SELF_SIGNED_CERT | None |
| Valid PEM then malformed DER PEM | 1 / 121 | Success, Authorization matched | Ignoring extra certs; ASN1 lib |
| Malformed DER PEM then valid PEM | 0 / 120 | DEPTH_ZERO_SELF_SIGNED_CERT | Ignoring extra certs; ASN1 lib |
| Unset at launch, assigned in child before first TLS query | 0 / 120 | DEPTH_ZERO_SELF_SIGNED_CERT | None |

Malformed block was exactly `-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n`.
The child used this observable sequence:

```js
const tls = require("node:tls");
if (process.argv[2]) process.env.NODE_EXTRA_CA_CERTS = process.argv[2];
console.log(JSON.stringify({
  extra: tls.getCACertificates("extra").length,
  default: tls.getCACertificates("default").length,
}));
fetch(process.argv[1], {
  headers: { authorization: "Bearer " + "ab".repeat(32) },
}).then(r => r.json())
  .then(x => console.log(JSON.stringify({
    ok: true, auth: x.auth === "Bearer " + "ab".repeat(32),
  })))
  .catch(e => console.log(JSON.stringify({ ok: false, code: e.cause?.code })));
```

Actual probe script SHA256
`cde35e8347dae450a057de006131d57419eb5fb1c5ada3a02cc06fcf259a8362`,
local ephemeral path
`C:/Users/HP/AppData/Local/Temp/hh-k016-tls-e2984cb95b964d479c7de8b9b66309ec/probe.cjs`.
Node reported 120 bundled, 167 system, 120 default roots in the unconfigured
probe. No claim that Rust's existing bundled roots exactly equal Node's
particular bundled version is made.

## Rust decision and implementation

`package/chat-workspace/rust/src/backend/root_endpoint_client/http1.rs`:

1. Retain the existing `webpki_roots::TLS_SERVER_ROOTS` trust set.
2. On the first HTTPS endpoint construction, capture the process's inherited
   `NODE_EXTRA_CA_CERTS` path (OS-native path, empty treated as unset).
   Use the already-locked rustls-pki-types 1.16.0
   `CertificateDer::pem_file_iter` to stream certificate entries in order.
   Append each validated DER trust anchor through `RootCertStore::add`.
3. Stop on the first I/O, PEM or trust-anchor parsing failure. Preserve the
   standard store and any accepted prefix. Emit a best-effort stderr warning
   with the actual Rust error. This matches the measured Node admission
   behavior; warning text and diagnostic code are native to their runtimes.
   A file without certificate entries adds no trust.
4. Cache the immutable store process-wide using `OnceLock`; each config uses
   that same trust set. Standard rustls 0.23.46 verifier, ring provider, safe
   protocol versions, ServerName verification and HTTP/1.1 ALPN are unchanged.
   No TLS retry, trust-all verifier, insecure environment override or alternative
   credential transport is introduced.

Dependency API verified directly in the resolved registry source:
`rustls-pki-types-1.16.0/src/pem.rs:16–69` (streaming PEM iterator),
`rustls-0.23.46/src/webpki/anchors.rs` (RootCertStore clone/add).
No manifest or lockfile change. The endpoint constructor remains synchronous
and network-free; HTTPS startup may read the explicitly configured CA file.

**Startup limit:** Node captures the environment input at process launch.
Rust's current standalone slice has no executable startup owner; its first
HTTPS endpoint constructor is the snapshot boundary. The actual source
workspace constructs its one endpoint client at startup, before local config
and requests. Future Rust startup integration must preserve this ordering and
inherited environment/current directory until construction. Late assignment
before the first standalone Rust constructor is not claimed to reproduce
Node's process-launch behavior; late edits after snapshot do not alter trust.
The full launch path is a later integration check. This scoped change does
not implement Node's unrelated optional system/OpenSSL CA selection switches,
OpenSSL auxiliary trusted-certificate PEM formats, exact bundled root parity
or unsafe NODE_TLS_REJECT_UNAUTHORIZED behavior.

## Focused actual Rust tests and handoff

`package/chat-workspace/rust/tests/root_endpoint_tls.rs` generates a private
CA and a distinct IP SAN leaf signed by it, then serves actual loopback TLS.
Fresh child test processes exercise the actual public constructor and
catalog call with independently inherited CA input. The server verifies the
route, authenticated header and successful Result; rejected cases must fail
the actual TLS handshake. Cases: valid, unset, missing, no PEM, valid prefix,
malformed prefix, unrelated CA, wrong hostname, multiple valid anchors, and
process snapshot after removal of its private CA file. No test injects a
replacement ClientConfig or mutates the shared harness environment.

Source-stable SHA256 (relative to `package/chat-workspace/rust/`):

- `src/backend/root_endpoint_client/http1.rs`:
  `dd5891ad7d9ff074cc4fbcac250d4d78555d42b91ac0810e90079ec91d271441`
- `tests/root_endpoint_tls.rs`:
  `d312962bb1a4a2491c3247c8a34b09de33b72a9271e6dd0e4e2a039d6749948e`

Direct rustfmt --check --edition 2024 on both files: exit 0.
git diff --check: exit 0 (tracked diff only). No Cargo commands by this
worker; A owns live Cargo. Requested focused and joint Cargo validation,
followed by fresh independent scoped differential verification before any
G5 decision. No accepted Public, G6, commit or production change.
