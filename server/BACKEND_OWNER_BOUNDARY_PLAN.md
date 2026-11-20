# Slice 8 — Server-owned Backend mutation boundary

Follow `skill/implention/SKILL.md`: scope, plan, isolated proof, stress, source-boundary 0.

## Motivation / current actual boundary

Slice 7 adds a durable Gateway Send-ID SQLite fence, but the canonical Backend
HTTP `POST /<48-hex>/api` accepts the URL bearer alone. If another caller
obtains that URL, it may submit `send`, `cancel`, `pause` or other mutating
`DesktopRequest` directly, bypassing the Gateway durable journal/priority.
The Backend is intentionally a single Session engine; do not duplicate it.

## 8A — Backend server-managed owner mode

Explicit opt-in `HH_CHAT_GATEWAY_OWNER_TOKEN` **only when started by Server**.
The token is a new, independently generated random 256-bit bearer and is NOT
part of `workspace_ready`, the HTML assets, SSE frames, error messages or
user-visible config. At backend startup, verify strict lower-case hex 64;
invalid/empty explicitly supplied value rejects startup. In managed mode
every local HTTP `POST /api` must present exactly one
`X-HH-Gateway-Owner` header matching the secret (constant-time comparison);
reject before parsing body or invoking `DesktopRequest`. Includes Send,
Stop, Pause, Draft/History/etc, not just Send. No other direct mutation
paths allowed; upload routes need explicit review and fail-closed if mutable.
In legacy Host-managed mode (environment absent), preserve current behavior.
Read-only `GET /events-after` still uses its existing private URL and relay;
full URL is never exposed to external clients by Server. No synthetic receipt.

## 8B — Server spawn and HTTP adapter

`server/src/backend_process.public.ts` creates a per-process cryptographic
token for **managed** spawns; inject it in the explicitly allowlisted child
environment, return only to Server runner memory as `ownerToken`, never in
readiness stdout/diagnostics. The `ChatWorkspaceHttpBackendPort` receives
the token only from trusted Server config composition and includes it on
every backend `POST /api`, not on public client requests. Config `apiUrl`
legacy/test mode remains opt-in without the token and retains exact old
semantics; do not silently downgrade if a managed token is configured but
rejected by the Backend. Bound and validate tokens, URLs, request fields.

## 8C — Composition/acceptance

Server runner uses `startBackendProcess` managed token with Gateway backend
port; no token in `server.example.json`, `workspace_ready`, HTTP response,
log or client SSE. Loopback-only Server bearer remains independently required.
All Gateway routes (Stop P0, intervention P1, Pause P2, Send P3) still traverse
same durable request/receipt journal and Send-ID fence.

Test matrix:
- backend managed mode: no header / wrong / duplicate / malformed / valid;
  valid header works for canonical `bootstrap`, `send` rejected before
  native invoke without header; compare legacy mode unchanged.
- real Electron Node server-owned backend: readiness URL GET works, direct
  `POST /api` denied, server-authenticated POST boot/open works and command
  transport still preserves Session result, Send-ID fence still enforces.
- process crash/stop cleans secret with process, spawn failures no leak;
  legacy Host Electron smoke and backend HTTP tests stay green.
- run Backend, Gateway, Server tests, types, lint and strict source gate 0.

## Deliberate limitations

This is a *managed HTTP mutation boundary*, not OS-enforced process isolation:
code with access to the child environment/parent process memory, or untrusted
plugins executing within the backend process, can steal the owner token;
the backend `/events` or assets remain on their existing loopback bearer
route; direct legacy Host mode remains compatible. No TLS/OAuth/multiuser
device ACL, per-view permissions, Session DB/event journal cross-DB atomicity,
full rich Composer/History, or Desktop thin-client cutover in this slice.

## Kết quả lát cắt 8A–8C

- **8A — Backend canonical:** `backend/src/runtime.public.ts` kiểm
  `HH_CHAT_GATEWAY_OWNER_TOKEN` là hex thường 64 ký tự khi có mặt,
  từ chối biến rỗng/sai định dạng trước bootstrap và xóa ngay biến
  môi trường trước khi sinh Native/MCP children. Chỉ giữ token trong
  local scope của HTTP owner. Managed mode yêu cầu đúng một raw
  `X-HH-Gateway-Owner` header cho mọi local `POST /api`;
  constant-time verify, 403 trước JSON/body/Session khi thiếu/sai/trùng.
  Các đường upload/font DELETE/POST bị chặn; GET read-only vẫn chạy.
  Chế độ Host cũ không có env giữ nguyên.
- **8B — Server spawn:** Mỗi child được cấp `randomBytes(32)` token
  riêng trong allowlisted environment, không được đưa vào URL,
  `workspace_ready`, logs hoặc client response. Sau GET readiness,
  server gửi hai malformed-JSON POST **không có native side effect**:
  không token bắt buộc 403; đúng token vào JSON parser 400/500.
  Backend cũ không hỗ trợ guard sẽ bị chặn từ startup.
- **8C — Gateway composition:** Backend HTTP adapter nhận
  `ownerToken?:string` tin cậy và tự gắn header trên mọi POST lệnh
  Stop/Intervention/Pause/Send. Server runner chỉ truyền token lấy
  từ spawned child, không phải payload client hay config JSON.
  Legacy `apiUrl` migration vẫn có hợp đồng riêng, không được coi
  là server-managed security.
- **Nghiệm thu:** Backend **36/36 PASS** (9 tests owner mới, có 128
  concurrent unauthorized Send), Gateway **56/56 PASS**, Server
  **73/73 PASS**, gồm canonical Electron Node thật và older-Backend
  readiness negative test. TypeScript Backend/Gateway/Server/Runner PASS,
  scoped lint 0, source gate **0 / 1.699 files / 5.636 edges**.

**Giới hạn:** guard này là kiểm quyền đột biến HTTP của server-managed
mode, không phải OS process isolation. Mã đọc được memory hoặc
environment của parent, plugin chạy ngay trong cùng trust boundary
vẫn có thể lấy khóa. Native Session DB/event journal chưa atomic;
chưa có OAuth/multiuser, full Composer/History, per-view ACL và Host
thin-client cutover.
