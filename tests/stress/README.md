# Session/tool stress harness

Harness này chạy full đường hiện tại:

`session-api -> session_runtime.exe -> provider SSE -> Session -> sandbox -> tool_runtime -> tool result`

Nó không gọi tool trực tiếp.

## Mặc định

- Local OpenAI-compatible endpoint: `http://127.0.0.1:18080/v1/chat/completions`
- Workspace: `D:\tools`
- Mặc định `--sessions=1`, chỉ có tối đa **1 runtime/session active**.
- Mặc định workspace dùng `--workspace-registry-mode=reconcile`. Chỉ nhận `refresh`
  hoặc `reconcile`; boolean cũ và `reuse` trả HHError theo schema chung.
  `[runtime].registry_mode` trong runtime TOML cũng phải là string của hai mode này.
- `refresh` áp dụng quyền trực tiếp bằng native OS. `reconcile` kiểm tra cây
  bằng native OS, bỏ qua mục đã đúng, sửa mục lệch hoặc thiếu. Sandbox giữ lỗi
  gốc theo path và không đọc/ghi registry state, journal, pending hay file lock.
  Linux dùng Landlock riêng cho từng child. Process và tool không tự đăng ký quyền.
- Multi-session mode (`--sessions=N`) chạy N runtime/session độc lập song song trên
  cùng workspace và cùng runtime TOML. Mỗi lane là đúng một `session_runtime.exe`
  chứa một Session; không có batch hoặc `session_id` selector.
- Harness gọi `map_static_config(workspace, runtime.toml)` một lần để resolve tool
  definitions, compaction prompt và static Session config. Các field dành riêng
  cho stress (mock provider/endpoint/model, timeout/context) được override sau đó.
- Lane 1 đăng ký Session đầu với `apply=true`. Ngay khi Session emit
  `sessions/workspace_access_ready`, harness mở gate cho các lane còn lại; chúng
  gọi `register_session(..., config, false)` ngay, không chờ lane 1 hoàn tất toàn
  bộ `register_session`. Event chỉ được emit sau khi workspace **và runtime
  permissions** đã apply xong, nên followers reuse toàn bộ permission set mà
  không registry/reconcile lại ACL/tree.
- Sau khi gate đã mở, mọi generation recovery của tất cả lane cũng dùng
  `apply=false`. Như vậy một workspace chỉ chịu pha apply/reconcile filesystem
  một lần trong cả campaign; mỗi Session/process chỉ reuse resource cần thiết.
- Network request nằm trực tiếp trong SessionConfig và được process consume ở
  process layer. Stress giữ tool network là `none`.
- Multi-session startup có barrier: endpoint giữ stream sau tool result đầu tiên
  của mỗi lane. Khi đủ N session đều sống, barrier mở và toàn bộ N session tiếp tục
  loop song song.
- Khi startup một lane lỗi, harness yêu cầu dừng, mở barrier và chờ tất cả lane
  cleanup. Các failure độc lập được giữ trong `causes` của HHError.
- Mỗi healthy Session generation chỉ mở **một provider tool turn**. Trong chính
  một SSE response đó, model mock phát `tool_index=0,1,2,...` liên tục.
- Endpoint nhả một tool call hoàn chỉnh, chờ `tool_result` thật của call đó rồi
  mới nhả call kế tiếp. Vì vậy toàn bộ chuỗi chạy trên cùng persistent
  `ToolWorker/tool_runtime.exe`, không tạo process mới giữa các tool.
- `--cases=N`: cùng turn đó phát đúng N tool calls rồi mới kết thúc model stream.
- `--cases=0`: cùng turn/SSE stream giữ mở vô hạn cho tới `Ctrl+C`, giới hạn thời
  gian, provider fault, hoặc session failure.
- Case success/failure xen kẽ để tỷ lệ hai nhóm cân bằng.
- Tool result được đọc từ envelope thật của `tool_runtime` (`results[0].ok`).
- Khi generation hiện tại hỏng, harness đóng runtime cũ trước rồi mới tạo session mới.
- Nếu runtime cũ không thể đóng sau retry, harness dừng thay vì tạo session thứ hai.
- Luồng Session IPC dùng protocol 3; handshake từ chối executable không đúng version. Giữ `stream_event` blocking reader hoạt động
  liên tục; chỉ đọc `request_status` snapshot khi nhận `tool_ready`,
  `request_finished` hoặc `request_failed`. Harness không polling status theo timer.
- Snapshot dùng activity version để không làm mất event đến đúng lúc
  `request_status` đang chạy.

Harness chỉ tạo/sửa dữ liệu probe riêng trong workspace:

`D:\tools\.hh_stress\...`

Các success case hiện dùng `read`, `glob`, `grep`, `write`, `edit_file`. Các expected-failure case dùng file/thư mục không tồn tại, regex sai, arguments sai, write sai đích, edit không tìm thấy old content hoặc tool không đăng ký. Expected failure chỉ PASS khi vẫn nhận được `role=tool` result có `results[0].ok=false`.

## Chạy

Chạy một turn duy nhất, phát tool vô hạn cho tới `Ctrl+C`:

```powershell
bun tests/stress/stress.ts
```

Chạy đúng 10.000 tool calls trong **một turn duy nhất**:

```powershell
bun tests/stress/stress.ts --cases=10000
```

Chạy **16 session song song**, không có tool log và mỗi session có một metric panel:

```powershell
bun tests/stress/stress.ts --sessions=16
```

Trong multi-session UI, `↑/↓`, `PgUp/PgDn`, `Home/End` cuộn viewport panel nội bộ;
`Ctrl+C` dừng graceful. Header chung giữ elapsed/completed/provider turns/deaths.
`--cases=N` trong mode này là **tổng số case của toàn bộ N session**, không phải N case
cho từng session. Nếu `N > 1`, `--cases` phải bằng `0` hoặc ít nhất bằng số session để
mỗi session có thể đi qua startup barrier với một tool result đầu tiên.

Giữ **một turn duy nhất** chạy 12 giờ:

```powershell
bun tests/stress/stress.ts --duration-hours=12
```

Các tham số chính:

```text
--workspace=D:\tools
--settings=D:\homegrowh_harness\configs\runtime.toml
--port=18080
--token-delay-ms=0
--cases=0                 0 = không giới hạn theo số case
--duration-hours=0        0 = không giới hạn theo thời gian
--tool-timeout-ms=15000
--startup-timeout-ms=120000
--operation-timeout-ms=25000
--result-grace-ms=2000
--recovery-delay-ms=250
--fault-every=0           0 = tắt fault injection
--context-limit=200000
--compact-threshold=20000
--color=auto               auto | always | never
--workspace-registry-mode=reconcile  refresh | reconcile khi đăng ký workspace explicit
--failure-log=D:\tools\.hh_stress\failures.jsonl
--sessions=1               >1 = multi-session panel mode
```

`failure-log` dùng JSONL append-only. Harness chỉ ghi một dòng khi một case không
đạt kỳ vọng; case đúng không tạo record. Mỗi record giữ sequence/call id/case/tool,
kỳ vọng, outcome/reason, thời gian chạy và raw result hoặc HHError liên quan để
có thể debug lại sau. File cũ không bị truncate khi bắt đầu một run mới.

Unit tests cho parser CLI và startup song song không khởi động native runtime hay model:

```powershell
node --experimental-strip-types --test tests/stress/*.test.ts
```

`--fault-every=N` chỉ dùng để kiểm tra chính recovery của harness. Cứ N case endpoint sẽ phát provider error sau khi đã stream tool call. Mặc định hoàn toàn tắt.

Trong một run khỏe, `endpoint.toolRequests` / `provider turns` phải giữ bằng `1`.
Nó chỉ tăng nếu harness phải dựng Session generation mới sau failure/recovery.

## Endpoint độc lập

Nếu chỉ muốn chạy mock endpoint:

```powershell
bun tests/stress/mock_openai_endpoint.ts --port=18080
```

Health endpoint:

```text
GET /health
```

Provider endpoint:

```text
POST /v1/chat/completions
Accept: text/event-stream
```

Endpoint stream theo OpenAI chat-completions SSE, bao gồm token `content`,
fragmented `tool_calls`, usage chunk và `[DONE]`. Một request có thể chứa toàn bộ
chuỗi tool call dài; không dùng mô hình một tool call / một provider request.

## Tiêu chí đo

### 1. Case phải thành công

- `total`
- `success`
- `failed`
- success rate

### 2. Case phải thất bại

- `total`
- `correct fail`: có tool result hợp lệ và `results[0].ok=false`
- `wrong fail`
- handled rate

`wrong fail` được phân loại thành:

- `no_result`: tool được approve nhưng không thấy event `tool_result`
- `hang`: command vượt watchdog của harness
- `timeout`: runtime/session trả HHError timeout
- `session_dead`: session/runtime chết trước khi case trả tool result
- `unexpected_success`: case đáng lỗi nhưng tool trả success
- `invalid_result`: có result nhưng envelope không hợp lệ

### 3. Sức khỏe session

- `deaths`
- `recoveries`
- `generation`

Ở single-session mode, panel trái chỉ log ngắn:

```text
[tools call] read
[tools call] grep
[tools call] edit_file
```

Panel phải hiển thị live toàn bộ metric trên.

Ở multi-session mode không có tool log. Mỗi session có một panel riêng gồm success,
expected-failure, wrong reasons, calls/results/completed, generation/deaths/recoveries,
status và last error; các panel nằm trong viewport scroll nội bộ của harness.

Màu terminal được tiết chế theo trạng thái: cyan cho tool event, green cho kết
quả đúng, yellow cho recovery/cảnh báo, red chỉ cho lỗi/death. Metadata và trạng
thái zero dùng màu mặc định/dim. Không dùng background. `--color=auto` là mặc
định và tôn trọng biến môi trường `NO_COLOR`.

`TOTAL ELAPSED` ở đầu panel phải dùng monotonic clock và cập nhật khoảng mỗi
100 ms theo dạng `HH:MM:SS.mmm`, nên vẫn chạy liên tục kể cả khi không có tool
event mới.
