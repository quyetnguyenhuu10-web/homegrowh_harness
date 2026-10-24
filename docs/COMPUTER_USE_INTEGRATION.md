# Nối Computer Use vào Agent / Session V2

## Vị trí và trạng thái đã kiểm tra (2026-10-15)

| Boundary | Nơi sở hữu / thay đổi | Hiện trạng |
| --- | --- | --- |
| Model-visible API | `package/tools/src/tool_definitions.json` | Bootstrap gồm `RequestWorkspaceAccess`, `LoadTool`, `ListMcp`, `LoadMcp`; không sao chép vào Session V2 |
| Typed tool definitions | `package/tools/src/tool_groups/{standard,computer_use}.json` và `package/tools/src/registry/index.ts` | Cùng một nguồn schemas cho runtime TypeScript và Session V2; ComputerUse executor chưa đăng ký |
| Session tool approval/result | `package/sessions_v2/src/tool/tool_call.cpp` | Đã có cơ chế chung; chưa dispatch Computer Use |
| Tool execution route | `package/tool_runtime/src/tool_runtime/runtime/execution.dispatch.support_public.cpp` | TypeScript/native executor; không được dùng child sandbox để vượt quyền GUI |
| Plugin capability | `plugins/computer_use_broker/plugin.json`, capability `computer.broker`, API `execute` | Manifest đã có |
| Broker policy | `plugins/computer_use_broker/src/broker.public.ts` | Có target/observation/grants/deadline; Loader entry thiếu adapter tin cậy |
| Plugin service | `package/plugin/src/service/` | Resolve/invoke capability; không tự cấp quyền GUI |
| Native service | `src/computer_use/service.public.cpp` và `service.dispatch.support_public.cpp` | Resident `homegrowth_harness.exe -- computer_use`, Message Hub/CBOR |
| Native operations | `lib/computer_use` public `<computer_use>` | Win32/UIA/capture/input |
| Agent usage docs | `docs/COMPUTER_USE_AGENT.md` | File bình thường; Agent chủ động dùng `read` |

## Đường gọi cần bổ sung

```text
Model: ComputerUse(request object)
  -> Session V2: validate registered tool + approve tool + correlate call_id
  -> trusted adapter: derives owner/session/request/deadline (not model input)
  -> Plugin Service resolve("computer.broker") / invoke("execute", {ctx,request})
  -> computer_use_broker: authenticate + authorize + target/observation policy
  -> Host-owned native ComputerWorker adapter: CBOR on Message Hub
  -> homegrowth_harness.exe -- computer_use
  -> lib/computer_use (via public API only)
  -> correlated Result/HHError -> Session tool_result -> model history
```

Không đưa `auth_token`, PID/handle worker, địa chỉ Message Hub hay Caller
identity vào model-facing tool definition. Tool definition chỉ chứa **tên,
mô tả ngắn, JSON Schema của request**. Hướng dẫn thao tác, ví dụ và giới hạn
được giữ riêng trong `docs/COMPUTER_USE_AGENT.md`.

## Các khối thực thi bắt buộc trước khi bật tool

1. **Trusted process owner:** Spawn native `computer_use` bằng chính
   `homegrowth_harness.exe`, đăng ký ready/reply addresses, cấp secret qua
   child environment, giữ `hProcess`/Job Object và đóng tài nguyên đúng owner.
   Không spawn một worker mới cho mỗi tool call; một process phục vụ nhiều
   request. Trên timeout kết thúc đúng child process được owner tạo, không kill
   app người dùng; đánh dấu phiên native unavailable, không tự retry action.
2. **ComputerWorker adapter:** Chuyển các phương thức `listWindows`,
   `resolveWindow`, `launchApp`, `observe`, `act` thành các request CBOR có
   `request_id`/`reply_address`, nhận reply correlated và giữ nguyên HHError.
   Định tuyến `app_id` qua Host allowlist; API native `launch_app` hiện nhận
   executable path, không thể cho model truyền path trực tiếp.
3. **Trusted identity / authorization:** Không gọi Loader `plugin.invoke()`
   bằng `ctx` do model tạo. Broker `src/index.ts` hiện fail-closed có chủ đích.
   Adapter Host/Session phải xác thực identity theo nguồn transport đáng tin cậy
   và cấp grants `discover`, `observe`, `interact`, `desktop_input`, `launch`
   theo policy; permission GUI không kế thừa từ filesystem sandbox.
4. **Session dispatch:** Chặn `ComputerUse` ở Session tool orchestration theo
   cùng approval/cancel/tool_result contracts đang có. **Không** thêm một
   TypeScript executor trong sandbox để truy cập trực tiếp GUI/HWND/native
   process; Host/UI không được tự tạo một Session flow thứ hai.
5. **Model-facing schema / registry:** `ComputerUse` thuộc nhóm `computer_use`
   được nạp bằng `LoadTool`, mặc định không gửi tới model; cần triển khai và
   kiểm thử native adapter trước khi công bố quyền chạy thực sự. Model nhận
   **một** request object với `kind`, `operation`, `target_id`,
   `observation_id`, `mode`, `action` tùy biến thể như Broker `ComputerRequest`.
   Không đưa `ctx` vào schema. Thêm contract tests so khớp schema và validator.
6. **Image semantics:** Broker hiện có `image.bytes` là PNG nhị phân; agent
   cần xem ảnh qua một kết quả multimodal được Session hỗ trợ, không đẩy
   nguyên CBOR/Uint8Array vào JSON text hoặc nhầm `accepted` của Hub với
   `delivered`/business success. Bảo toàn correlation và giới hạn frame 16 MiB.
7. **Verification:** Test với native process và GUI fixture độc lập: ready,
   auth denial, permission denial, target stale, screenshot, action confirmation,
   timeout làm chết đúng child, process không bị orphan, preserved error causes,
   và Session tool_result đầu-cuối. Chỉ bật definition sau khi các test qua.

## Agent biết đường dẫn hướng dẫn bằng cách nào?

Host hiện ghép `WORKSPACE_ACTIVE.md` và `GUIDE_TOOL.md` vào
`PreparedSessionConfig.conversation.context_prompt` tại
`host/cliV2/src/lib/session-config-api.ts`.
Chỉ có chỉ dẫn ngắn trong `GUIDE_TOOL.md`: khi `ComputerUse` khả dụng,
Agent phải nạp nhóm `standard` để có `read`, rồi mở tài liệu từ đường dẫn tuyệt đối do Host
điền vào placeholder `{{COMPUTER_USE_GUIDE_PATH}}`. `buildContextPrompt`
chỉ thay thế **đường dẫn**, không đọc file Markdown. Điều này hoạt động khi
workspace của Agent khác thư mục repo Harness, vì cấu hình sandbox V2 cho
phép read/execute bên ngoài workspace theo `permissions.read_execute_roots`.

`GUIDE_TOOL.md` chỉ liệt kê ngắn gọn các tool có trong từng nhóm, cách dùng
`LoadTool` và đường dẫn để Agent tự đọc hướng dẫn Computer Use
khi cần. Không có tài liệu hướng dẫn `standard` bắt buộc phải đọc trước.

Kết quả `read` được đưa vào tool result/history thông thường, có thể bị
compaction theo policy. Agent tự đọc lại tài liệu nếu cần. Không đẩy tài
liệu vào fixed context, tool description, hay một luồng nhớ đặc biệt.
