# Codex cross-session cache: bản sửa và kiểm chứng

## Phạm vi bản sửa

- `plugins/codex_gateway/src/backend/gateway.mts`: phát header upstream `session-id`, `thread-id`, `x-client-request-id` theo conversation ID ổn định cho cả HTTP và WS, đồng bộ với `prompt_cache_key`. Không gửi underscore aliases.
- `plugins/codex_gateway/src/backend/websocket.mts`: handshake dùng `thread-id`; continuation gom native `response.output_item.done`, reconcile với terminal output, ưu tiên fields native/opaque đã hoàn tất, giữ thứ tự theo output index hoặc thứ tự stream khi không có index.
- Snapshot private chỉ commit sau completed hợp lệ. Index thiếu/mâu thuẫn hoặc item malformed vô hiệu hóa baseline cho lần delta kế tiếp; request kế tiếp dùng full input trên socket khỏe, không đoán output và không sửa history.
- Failed/incomplete/error/cancel không cấp baseline mới. Không retry missing predecessor sau khi đã nhận output, kể cả không có response.created. Prewarm bất ngờ sinh output bị từ chối, không phát generation sau đó.
- Các `.mjs` tương ứng đã được regenerate từ `.mts` bằng build chính thức.
- Tests, HTTP trace/live benchmark assertions và README đã chuyển sang tên header chính chủ. Không chạy benchmark live.

Không đổi public API/schema của Harness, model namespace, credentials, lifecycle, TTL, native Session V2, transport HTTP localhost hoặc DB. Chỉ sửa wire adapter upstream và private continuation state tại owner gateway. Lỗi đi qua error normalization/HHError boundary hiện có; upstream events được relay không sửa.

## Regression trước và sau

Trước khi emit implementation mới, regression snapshot mới tái hiện **6 failures / 10 cases**, gồm replay reasoning cũ trong delta, mất encrypted field và chấp nhận baseline sparse. Assertion identity mới trên runtime cũ cũng fail vì header hyphenated thiếu.

Sau sửa:

```powershell
node --test plugins/codex_gateway/tests/websocket.test.mjs plugins/codex_gateway/tests/session_identity.test.mjs plugins/codex_gateway/tests/cache-policy.test.mjs plugins/codex_gateway/tests/gateway.test.mjs plugins/codex_gateway/tests/gateway-usage.test.mjs plugins/codex_gateway/tests/multi_turn_provider_trace.test.mjs package/chat-workspace/internal/session/tests/codex-endpoint.test.mjs
```

**63 pass, 0 fail.** Bao gồm 18 regression snapshot/safety mới; fixtures gửi terminal output rỗng, thiếu encrypted fields, thiếu một item, indexed out-of-order, item không index, item lặp, malformed/sparse/conflicting snapshot, failed/incomplete/error/cancel và prewarm output bất thường. Các tests kiểm tra SSE downstream không bị rewrite và delta chỉ chứa phần mới qua nhiều lần gọi.

Hai observation probes từ đợt nghiên cứu cũng chạy lại:

```powershell
node docs/research/codex-cache-affinity-probe.mjs
node docs/research/codex-output-item-continuation-probe.mjs
```

- HTTP và WS đều: officialSessionHeaderMatches=true, officialThreadHeaderMatches=true, underscore headers absent, promptCacheKeyMatches=true.
- Output-item probe: continuesFromFirstResponse=true, secondDeltaTypes=[user], replaysAlreadyEmittedReasoningInDelta=false.

## Build và gates

- `npm --prefix plugins/codex_gateway run build`: PASS, Node backend 23 modules emitted và panel assets build xong.
- `npm --prefix plugins/codex_gateway run typecheck`: PASS.
- `node --check plugins/codex_gateway/tests/cache-restart-live.mjs`: PASS (syntax only, không gọi model).
- `npm run verify:quick`: **10/10 PASS**.
- `npm --prefix plugins/codex_gateway test`: **99 pass / 2 fail / 101 tests**.
  - `capability-map.test.mjs`: expected list không có `uninstall`, manifest hiện tại có API này. Test chỉ đọc manifest, không gọi đường provider vừa sửa.
  - `process-isolation.test.mjs`: duplicate panel open nhận `Plugin output validation failed` thay vì expected text `already exists`. Test mở/đóng panel qua loader, không stream model request.
- `npm run verify:semantic`: **28/32 checks pass**; bốn group lỗi ngoài phạm vi gateway cache:
  - MCP library contracts: `Missing MCP schema`.
  - Plugin loader: Electron child disconnected.
  - CLI regression: credential save trả `system_error` thay vì `success`.
  - TUI regression: hai fixture paths gặp `EUNKNOWN` khi open.

Không chỉnh manifest, loader, MCP schemas, credential test hoặc TUI fixture/checker để làm các suite xanh. Không tuyên bố toàn bộ repo PASS.

## Giới hạn / áp dụng

Chưa gọi OAuth/model thật, chưa định lượng thay đổi cache hit backend, chưa GUI E2E, chưa install/deploy hoặc restart gateway đang chạy. Build chỉ cập nhật artifacts trong workspace; runtime đang sống cần reload/restart đúng owner để nạp code mới. Không thể cam kết cache hit tuyệt đối vì cache backend còn phụ thuộc prefix, routing, account, model và eviction. Báo cáo nghiên cứu gốc giữ nguyên các quan sát **trước sửa** để làm bằng chứng; xem ghi chú này cho trạng thái sau sửa.
