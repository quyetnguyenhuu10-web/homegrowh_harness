# Computer Use — hướng dẫn cho Agent

Tài liệu này là **hướng dẫn sử dụng**, không phải JSON Schema hay lời hứa rằng
Computer Use đã được bật. Chỉ gọi công cụ `ComputerUse` nếu nó thực sự xuất hiện
trong danh sách tools của phiên hiện tại. Nếu không có, báo rõ không có quyền
truy cập GUI; không thay bằng lệnh Shell/Terminal để vượt qua cơ chế cấp quyền.

## Cách gọi

`ComputerUse` nhận một **request object** có tên trường rõ ràng. Các ví dụ
dưới đây mô tả hợp đồng dự kiến của tool ở tầng Agent (không gửi metadata của
Host/Broker vào input của model):

```json
{"kind":"target","operation":"list"}
```

Trả về danh sách `window_id`, PID, tiêu đề và bounds của các cửa sổ mà caller
được phép phát hiện. Danh sách này có thể chứa tiêu đề nhạy cảm.

```json
{"kind":"target","operation":"attach","window_id":"<window_id from list>"}
```

Giữ `target_id` do Broker trả về cho các lời gọi tiếp theo. Một window ID hoặc
title không thay thế `target_id`. Để mở ứng dụng, chỉ dùng
`{"kind":"target","operation":"launch","app_id":"<allowed-app-id>"}`
khi Host đã cung cấp allowlist; **không** cung cấp đường dẫn executable tùy ý.

```json
{"kind":"observe","target_id":"<target_id>","mode":"both","max_depth":5,"max_elements":200}
```

`mode` là `uia`, `screenshot` hoặc `both`. Dùng UI Automation để đọc cấu trúc
điều khiển, ảnh chụp để nhận diện vị trí. Kết quả có thể gồm `elements`, `image`
(PNG binary) và `observation_id`. Screenshot không bảo đảm nội dung cửa sổ được
render đầy đủ; UIA có thể không nhìn thấy tất cả controls. Không tự suy diễn
thành đã xác minh khi không có dữ liệu thích hợp.

```json
{"kind":"act","target_id":"<target_id>","action":{"method":"uia","operation":"invoke","selector":{"automation_id":"101"}}}
```

Ưu tiên UIA với selector cụ thể (`automation_id`, `name`, `class_name`,
`control_type`); các thuộc tính được nối bằng AND và yêu cầu một kết quả duy
nhất. `set_value` cần `value`. Các operation hỗ trợ: `invoke`, `set_value`,
`toggle_on`, `toggle_off`, `select`, `expand`, `collapse`, `scroll_into_view`,
`focus`. Không dùng `uia/scroll` đến khi native adapter có schema hướng cuộn
chính thức. Nếu UIA trả lỗi, báo lỗi hoặc đề nghị một hành động rõ ràng; không
tự động chuyển qua keyboard/click tọa độ.
UIA `invoke` tác động trực tiếp lên control thuộc cửa sổ đã xác thực,
**không cần giành foreground** từ ứng dụng đang hoạt động. Ưu tiên cách này
khi Chrome/TUI đang giữ focus và control hỗ trợ `InvokePattern`.

Với thao tác tọa độ, cần **một quan sát screenshot mới trong cùng session**:

```json
{"kind":"act","target_id":"<target_id>","observation_id":"<observation_id>","action":{"method":"mouse","operation":"click","x":250,"y":200,"button":"left"}}
```

`x`/`y` là tọa độ pixel màn hình tuyệt đối, không phải tọa độ tương đối cửa
sổ. Chỉ sử dụng điểm nằm trong bounds hiện tại của cửa sổ được phép. Broker
kiểm tra TTL, window identity, bounds và yêu cầu screenshot hợp lệ. Một
`observation_id` có thời hạn mặc định **5 phút** (có thể cấu hình tối đa 10 phút),
đủ để model suy luận và gọi tool tiếp theo. Khi hết hạn cần chụp lại screenshot.
Đừng tái sử dụng quan sát sau khi kích thước cửa sổ hoặc nội dung giao diện thay đổi.
Với `mouse/move`, `mouse/click`, `mouse/drag` hoặc `mouse/scroll`, native đưa
con trỏ tới tọa độ **vật lý** bằng Windows API, cùng hệ tọa độ với
`window_bounds` và screenshot. `mouse/move` chỉ di chuyển con trỏ ngay cả khi
cửa sổ ở nền. `mouse/click`, `mouse/drag`, `mouse/scroll` và keyboard cần
cửa sổ đã xác thực ở foreground; nếu Windows từ chối, tool trả lỗi chứ không
nhấn nhầm ứng dụng đang giữ focus.

Các keyboard action có dạng
`{"method":"keyboard","operation":"press","text":"CTRL+S"}` hoặc
`{"method":"keyboard","operation":"type","text":"..."}`. Chỉ dùng
trên cửa sổ đã cấp quyền, đã kiểm tra focus và khi thao tác thực sự cần thiết.

Khi kết thúc với một target không cần giữ lại, gọi
`{"kind":"target","operation":"release","target_id":"<target_id>"}`.

## Quy tắc thực thi và kết quả

- Agent chỉ truyền phần request nghiệp vụ. `owner_id`, `session_id`, `request_id`,
  `deadline_ms`, auth token, Hub address, process handle và các quyền được lấy từ
  Session/Host đáng tin cậy, **không phải** đối số do Agent tự khai báo.
- Mọi hành động có hiệu ứng lên máy tính phải được cấp quyền theo capability và
  target. Không chuyển sang Shell, terminal hoặc executable trực tiếp để né
  `permission_denied`, `not_found`, `stale_target`, `stale_observation`, `busy`.
- `injected`/`invoked` chỉ chứng minh đầu vào đã được gửi/thao tác đã được gọi,
  **không** chứng minh ứng dụng đã xử lý xong. Thực hiện observation riêng nếu
  cần xác minh kết quả.
- Mỗi tool request có deadline riêng, không phải thời gian sống của tiến trình.
  Timeout/cancel có thể khiến trạng thái thao tác **không xác định**; đừng lặp
  lại thao tác có tác động phụ nếu chưa quan sát lại hoặc được phép rõ ràng.
- Không ghi lại screenshot, tiêu đề cửa sổ hoặc văn bản nhạy cảm ngoài nhu cầu
  của tác vụ. Hỏi xác nhận cho thao tác có thể xóa, gửi, mua hoặc làm lộ dữ liệu
  khi cơ chế cấp quyền yêu cầu.
- Nếu tool không có trong phiên hoặc Broker/worker chưa kết nối, thông báo
  giới hạn thực tế. Không giả lập kết quả GUI.

## Trạng thái tích hợp

`ComputerUse` được cấp quyền riêng cho từng hội thoại bằng
`repo.json.repository.computer_use` (`disabled`/`enabled`; mặc định disabled).
ChatContainer chỉ hiển thị và gửi lựa chọn qua Message Hub, không truy cập
quyền hoặc process của Host. Host khóa `repo.json` trong thời gian Session chạy,
ký yêu cầu bằng secret chỉ chia sẻ với Plugin Service và chạy Broker/worker
thông qua Message Hub. Tool call đi qua `approve_tool` với ID thật của provider;
Session xác thực correlation và phát tool_result chuẩn. Ảnh screenshot dùng
`input_image` cho model và chỉ metadata trong hàng giao diện.

Plugin không tự cấp quyền dựa trên model args; app launch không có allowlist
được tin cậy sẽ bị từ chối. Binary native thực hiện kiểm tra identity/focus
riêng. Việc load tool và đọc hướng dẫn **không cấp quyền GUI**. `ComputerUse`
chỉ có thể thao tác khi quyền hội thoại đã bật, Plugin Service đang hoạt động
và native process khởi tạo thành công; lỗi ở bất kỳ lớp nào đều phải trả kết
quả lỗi gốc thay vì giả lập thực thi thành công.
