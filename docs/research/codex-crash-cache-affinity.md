# Codex: lỗi/crash không tự invalidate prefix/cache affinity

> Cập nhật: phần giới hạn pin chỉ ở RAM đã được thay thế bằng [durable state theo Database/conversation ID](codex-durable-cache-state.md). Báo cáo dưới giữ bằng chứng của bước sửa crash trước.

## Những lỗi cụ thể đã sửa

Đối chiếu lại upstream checkout `vendor/codex`, commit `67f0994b532b8740f14b5b738af7b7b2a915b1d6`, phát hiện ba vấn đề phía client chưa được bản sửa header/baseline trước giải quyết:

1. **Thiếu cookie routing qua reconnect.** Gateway đúng `session-id` nhưng không giữ/replay các pin hạ tầng server trả về. Codex chính chủ có cookie store cho HTTP/WS: `websocket-client/src/lib.rs:171-200` thêm cookie trước handshake và nhận Set-Cookie kể cả rejected upgrade; `http-client/src/chatgpt_cloudflare_cookies.rs:106-125,197-213` giữ infrastructure cookies, có `__oailb`/`__cflb`. `chatgpt_routing_affinity.rs:16-19,44-83` chỉ rõ pin là routing hint best-effort, có scope/expiry, không phải auth hay KV cache handle.
2. **Xóa token của cùng turn khi socket hỏng.** Local `retireConnection()` trước đây xóa `turnState`; handshake mới còn overwrite token. Upstream `core/src/client.rs:1827-1838` chỉ thay turn-state khi auth owner thay đổi, còn reset WebSocket bundle riêng. Mỗi turn mới có OnceLock mới (`746-758`), không phải mỗi reconnect mới.
3. **Completed upstream bị rollback vì local delivery crash.** Local code đợi `emit(completed)` rồi mới commit state; callback lỗi/abort làm mất socket tốt. Chính chủ commit `LastResponse` trước khi gửi completed tới consumer (`core/src/client.rs:2732-2765`). Tầng socket cũng trả connection về owner trước khi bàn giao completion (`codex-api/src/endpoint/responses_websocket.rs:388-403`).

Nguồn pinned:
- https://github.com/openai/codex/blob/67f0994b532b8740f14b5b738af7b7b2a915b1d6/codex-rs/websocket-client/src/lib.rs
- https://github.com/openai/codex/blob/67f0994b532b8740f14b5b738af7b7b2a915b1d6/codex-rs/http-client/src/chatgpt_cloudflare_cookies.rs
- https://github.com/openai/codex/blob/67f0994b532b8740f14b5b738af7b7b2a915b1d6/codex-rs/core/src/client.rs

## Ranh giới sửa

- `src/backend/routing_affinity.mts` mới: deterministic endpoint-local pin store cho **chỉ** `__oailb`/`__cflb`. Scope chặt hơn global store của upstream: auth owner + conversation ID + exact HTTPS origin/path. WSS chuẩn hóa sang HTTPS để HTTP fallback dùng cùng pin. Tôn trọng path/domain/expiry, deletion, Max-Age precedence; duplicate/oversized/malformed pin không replay. Không chứa account cookie, không persist disk, không tự refresh clock qua request activity.
- `gateway.mts`: owner tạo một store dùng chung HTTP/WS; thu pin trước khi trả lỗi HTTP; chỉ gắn cookie tới fixed upstream endpoint; không đi theo redirect; không forward Set-Cookie về local client. Stop đúng owner mới clear store.
- `websocket.mts`: thu pin từ successful/rejected upgrade; socket retirement không xóa same-turn token. Handshake mới không overwrite token của turn còn đang tiếp. Token vẫn reset khi user turn thực sự thay đổi hoặc auth owner khác.
- Commit successful completed snapshot trước callback delivery. Callback lỗi vẫn throw nguyên lỗi về owner, không được gọi success, không tự dispatch tool, không ghi DB/history thay client. Socket/predecessor chỉ giữ nếu upstream completed đã được xác nhận.
- Failed/incomplete/transport error/dang dở vẫn retire socket theo chính chủ; không dùng response ID chưa hoàn tất làm predecessor. Request kế tiếp có thể full replay/prewarm nhưng stable prefix/identity và pin còn hạn không bị code xóa chỉ vì crash.
- Local response backpressure chờ drain có AbortSignal, tránh caller đã chết mà request vẫn kẹt busy vô hạn.
- Trace chỉ thêm booleans `routingPinReused` và `turnRoutingReused`; trace script redact Cookie/Set-Cookie. Không log routing values/token.

Không đổi public Harness API/schema, native Session V2, DB, quyền, auth selection, model hay TTL. Không thêm fallback/retry model ngoài behavior đã có; mỗi caller request vẫn một generation, ngoại trừ missing-predecessor recovery đã tồn tại và chỉ chạy khi chưa có response output.

## Chỗ không được đánh đồng

**Reset predecessor không phải xóa prompt cache.** Upstream test `core/tests/suite/client_websockets.rs:2475-2571` thực sự yêu cầu sau response.failed thì request sau mở connection khác, gửi full input, không previous_response_id. Không được trích upstream như bằng chứng họ luôn giữ socket sau mọi lỗi.

Invariant thực hiện ở client: lỗi không đổi `session-id`/`prompt_cache_key`, không rewrite developer/tool prefix, không tự xóa routing pin còn hợp lệ; token đúng turn không bị reconnect xóa. Predecessor chỉ là compression/continuation state của socket.

Nếu downstream crash sau completed và chưa lưu output, request retry có history ngắn hơn: dùng full input do caller cung cấp trên socket tốt, không ép thêm output chưa được lưu chỉ để có delta.

Nếu **gateway process chết hẳn**, socket và pin RAM chết theo, kể cả Codex upstream cũng dùng process-local cookie store. Stable conversation ID/prefix vẫn phục hồi từ caller/history; bản sửa này **không** persist pin để hứa phục hồi vị trí serving worker sau OS process exit. Muốn kiểm chứng hard-process-crash end-to-end phải thử đúng lifecycle đó và đo backend; không thay bằng mock reconnect.

Ngoài ra backend có thể đổi worker/evict cache dù request byte-identical. Chưa có benchmark live sau patch, nên chưa kết luận thiếu pin là toàn bộ nguyên nhân cache miss người dùng quan sát. Không tuyên bố cache hit 100% hoặc cache lifetime vô hạn.

Đã đọc thêm `package/chat-workspace/src/backend/history_recovery.ts`: recovery có thể bỏ final Request thiếu tool result để history hợp lệ, không sửa DB. Không thay policy đó trong patch này. Nếu crash kèm history thật bị cắt/compaction/tool schema đổi, phải đối chiếu wire prefix thực tế; không coi một static-prefix hash là chứng minh toàn history giống nhau.

## Regression và kết quả

Trước sửa, suite crash local mới chạy 7 cases: 6 fail / 1 pass; thấy mất routing cookie và completed socket bị local delivery error đóng. Một fixture socket-close ban đầu chưa parse JSON HTTP error nên assertion được sửa để nhận cả HTTP 502 và SSE error đúng boundary. Fixture retry có user turn mới cũng được bổ sung server-issued token của turn đó trước crash, không dùng nhầm token turn trước.

Sau sửa thêm tổng **24 tests**:
- `tests/crash-affinity.test.mjs`: 9 tests qua real WS handshake/events với local dial interception (không public traffic). Socket bị terminate, failed/incomplete/error, same-turn retry/new turn/account switch, canceled local stream, completed delivery failure, caller history thiếu output. Assert prefix/full retry history, stable headers/key, cookie routing, token và không phát generation lặp.
- `tests/routing-affinity.test.mjs`: 15 tests cho cookie scope/expiry/deletion/malformed/duplicates/HTTP error/rejected upgrade fallback và không leak auth/session cookies.

Các fixture **không dùng mock cached_tokens để tự chứng minh cache hit**. Chúng chỉ kiểm tra wire/state invariants, routing hints và error preservation. Không gọi OAuth, không kill process ngoài test owner, không đụng gateway đang chạy.

Kiểm tra đã chạy:

```powershell
npm --prefix plugins/codex_gateway run build
npm --prefix plugins/codex_gateway run typecheck
node --test plugins/codex_gateway/tests/crash-affinity.test.mjs plugins/codex_gateway/tests/routing-affinity.test.mjs plugins/codex_gateway/tests/websocket.test.mjs plugins/codex_gateway/tests/session_identity.test.mjs plugins/codex_gateway/tests/cache-policy.test.mjs plugins/codex_gateway/tests/gateway.test.mjs plugins/codex_gateway/tests/gateway-usage.test.mjs plugins/codex_gateway/tests/multi_turn_provider_trace.test.mjs package/chat-workspace/internal/session/tests/codex-endpoint.test.mjs
bun test package/chat-workspace/tests/history-recovery.test.ts
npm run verify:quick
npm run verify:semantic
```

- Focused provider/cache suites: **87 pass, 0 fail**.
- History recovery (code không đổi): **5 pass, 0 fail**.
- Plugin build: PASS, 24 backend modules emitted; typecheck PASS.
- `verify:quick`: **10/10 pass**.
- Toàn plugin: **123 pass / 2 fail / 125 tests**. Hai fail giống đợt trước: capability list expected thiếu uninstall; duplicate panel open qua loader báo output validation khác expected text. Không sửa các test này để làm xanh.
- `verify:semantic`: **28/32 checks pass**. Bốn nhóm ngoài phạm vi như trước: missing MCP schema; Electron plugin disconnected; credential CLI system_error; TUI fixture EUNKNOWN. Không sửa/disable checkers hay baseline.

Build `.mjs` được regenerate từ `.mts`. Bản sửa nằm trong workspace; **chưa hot-deploy lần sửa crash này**, chưa live cache benchmark, chưa chạy Rust upstream tests. Bản hot-deploy trước đó chỉ chứa sửa header/baseline của đợt trước.
