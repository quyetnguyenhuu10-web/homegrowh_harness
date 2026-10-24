# Thử nghiệm: Agent sửa và cập nhật nóng plugin có sẵn

> **Ngày thử nghiệm:** 23/10/2026  
> **Dự án:** Homegrowh Harness Desktop  
> **Đối tượng:** Extension `codex-gateway` (thư mục `plugins/codex_gateway/`)  
> **Hội thoại thử nghiệm:** `bạn có thể tạo plugin không`  
> **Conversation ID:** `40da8dae-1f86-45b5-bba8-e248f75f2600`  
> **Nguồn đối chiếu:** `D:/hhdatabase/homegrowh_harness/<conversation-id>/conversation.db`, bảng `events`

## 1. Mục tiêu và tiêu chí đánh giá

Thử khả năng **agent sửa một extension đã tồn tại ngay trên source code của Homegrowh Harness**, thay vì chỉ đưa ra hướng dẫn hoặc mô phỏng kết quả. Sau khi sửa, agent phải có khả năng tự kiểm thử, yêu cầu Host triển khai, mở lại extension và kiểm tra giao diện trong cùng quy trình làm việc.

Đây là thử nghiệm **sửa plugin có sẵn**, không phải thử nghiệm tạo plugin hoàn toàn mới. Đối tượng đánh giá là khả năng agent thao tác **trực tiếp trên mã nguồn thật mà ứng dụng sử dụng** và đưa thay đổi đó vào runtime qua luồng agent → Session V2 → Host → renderer. Khi phát hành, repository/bản phân phối phải có baseline sạch; phép thử này không đánh giá chất lượng chung của workspace phát triển.

Tiêu chí thành công:

1. Nhận yêu cầu bằng ngôn ngữ tự nhiên và đọc đúng skill/quy tắc dự án.
2. Tìm đúng source extension cần sửa, giữ ranh giới backend/renderer và tài nguyên nhạy cảm.
3. Sửa source thật, viết kiểm thử và thực thi kiểm thử.
4. Gọi `ExtensionDeploy` với `install: true`, đi qua kiểm soát/phê duyệt của Host; Host xác nhận đã publish và install.
5. Gọi `ExtensionOpen` mở chính revision đã cập nhật, nhận ACK thành công.
6. Dùng Computer Use quan sát ứng dụng sau khi cập nhật và báo lại kết quả.

## 2. Bài toán thực tế được giao

Người dùng lần lượt yêu cầu:

- `bạn có thể tạo plugin không`
- `bạn có sửa đc plugin sẵn có phải build thời gian thực không`
- `bạn sửa extension codex gate way đển thêm 1 tab hiện usage qouta codex 5h và tuần đi`

Đầu ra mong muốn là một tab **Usage** trên extension Codex Gateway, hiển thị hạn mức **5 giờ** và **hằng tuần**, tỷ lệ đã dùng/còn lại, thời gian reset, trạng thái cập nhật và nút tải lại quota. Đây là tính năng đọc số liệu quota, không dùng để gửi prompt thử nghiệm.

Extension được khai báo trong `configs/extension.toml` với `id = "codex-gateway"`, `logic = "process"`, `directory = "codex_gateway"` và capability `models.register`. Vì vậy bài thử cũng xác nhận đường cập nhật nóng của **plugin process-mode** đang tồn tại.

## 3. Diễn biến thực tế từ DB hội thoại

DB ghi nhận **22 tool call**, trải từ khảo sát đến triển khai và quan sát giao diện. Các mốc dưới đây là `row_position` của sự kiện `tool_snapshot`, không phải số lượng dòng UI.

| Mốc DB | Tool / hoạt động | Ý nghĩa |
| --- | --- | --- |
| 62 | `LoadTool({"group":"standard"})` | Nạp các công cụ thao tác source. |
| 86 | `read` → `skill/add_plugin/SKILL.md` | Đọc quy trình tạo/sửa plugin trước khi sửa. |
| 110 | `ExtensionList({})` | Khảo sát catalog extension đang có. |
| 141–240 | `TerminalRun`, `read` | Khảo sát Git, Codex Gateway, quy tắc kiến trúc, Host panel/setup, plugin API và source hiện hữu. |
| 270–394 | `write`, `edit_file`, `TerminalRun` | Triển khai logic quota, tab Usage, điều chỉnh worker/lifecycle và bổ sung kiểm thử. |
| 418 | `TerminalRun` | Kiểm thử thay đổi của Codex Gateway và xác minh trước khi triển khai. |
| 448 | `ExtensionDeploy({"extensionId":"codex-gateway","install":true})` | Gửi yêu cầu Host build/publish/cập nhật extension đã sửa. |
| 473 | `ExtensionOpen({"extensionId":"codex-gateway"})` | Mở extension đã cài trong ứng dụng đang hoạt động. |
| 499–596 | `LoadTool(computer_use)`, `ComputerRegisterSession`, `ComputerScanWindows`, `ComputerScreenshotWindow`, `ComputerCancelSession` | Kiểm tra trực tiếp cửa sổ Desktop rồi giải phóng phiên Computer Use. |
| 624 | `content_snapshot` | Agent tổng kết kết quả sau vòng quan sát. |

### 3.1. Khảo sát trước khi sửa

Agent không viết mù. Nó đọc skill của Harness, tìm `plugins/codex_gateway`, kiểm tra `configs/extension.toml`, quy tắc engineering, giao diện setup panel và cách Host cung cấp tài nguyên cho extension. Điều này quan trọng vì UI của plugin không được trực tiếp sở hữu credential hay backend state.

### 3.2. Thay đổi chức năng

Các thay đổi ghi nhận trong luồng thực thi và được đối chiếu với source/test hiện có gồm:

- Đọc và chuẩn hóa quota theo cửa sổ thời gian 5 giờ và hằng tuần.
- Hiển thị số phần trăm đã dùng/còn lại, thời điểm reset và thao tác **Tải lại quota** trong tab **Usage**.
- Duy trì snapshot cũ khi có lỗi tải lại; không coi hạn mức thiếu dữ liệu là `0%`.
- Xử lý chuyển tab, lifecycle mount/dispose và hủy request đang chờ; không để phản hồi muộn dựng lại UI đã dispose.
- Chỉ cho renderer thấy các trường quota được cho phép. Việc đọc thông tin OAuth thuộc backend; không chủ động gửi prompt hay đưa token OAuth vào payload của UI.

Kiểm thử nguồn hiện có thể đối chiếu tại:

- `plugins/codex_gateway/tests/usage.test.mjs`
- `plugins/codex_gateway/tests/usage-panel.test.mjs`

### 3.3. Build, publish, install và open

Lệnh triển khai thực tế:

```json
{"extensionId":"codex-gateway","install":true}
```

Kết quả **Host trả về cho đúng tool call** ở sự kiện `tool_result`, DB row **458**, có:

```json
{
  "extensionId": "codex-gateway",
  "published": true,
  "installed": true
}
```

Trong danh sách `entries` của kết quả, `codex-gateway` ở chế độ `process` và được đánh dấu `installed: true`.

Ngay sau đó, agent gọi:

```json
{"extensionId":"codex-gateway"}
```

Kết quả `ExtensionOpen` tại DB row **483**:

```json
{"extensionId":"codex-gateway","opened":true}
```

Đây là **bằng chứng trực tiếp mạnh nhất của thử nghiệm**: Host thực sự xác nhận đã publish, install và mở plugin, chứ không phải agent chỉ thông báo suông. Kết quả được trả về trên các `tool_call_id` tương ứng; Session V2 tiếp tục được đến bước Computer Use, không phải kết thúc agent loop để người dùng tự cài/mở bằng tay.

### 3.4. Quan sát sau triển khai

Agent nạp nhóm `computer_use`, đăng ký phiên, liệt kê cửa sổ, chụp cửa sổ `Homegrowth Harness`, rồi hủy phiên Computer Use. Bản tổng kết cuối (DB row **624**) báo tab Usage đã hiển thị các số liệu thực tế tại thời điểm thử:

| Hạn mức | Còn lại | Đã dùng |
| --- | ---: | ---: |
| 5 giờ | 93% | 7% |
| Hằng tuần | 76% | 24% |

Đây là **số liệu agent báo trong hội thoại thử nghiệm**, không phải cam kết về quota ở thời điểm đọc tài liệu. Đã xác minh tool chụp cửa sổ được gọi và có kết quả; tài liệu này không thay thế một bộ kiểm thử thị giác tự động so sánh từng thành phần của tab.

## 4. Kết quả thử nghiệm năng lực sửa plugin

| Tiêu chí | Kết quả | Bằng chứng |
| --- | --- | --- |
| Hiểu cơ chế plugin hiện hữu | **Đạt** | Agent đọc skill, manifest, source và các hợp đồng Host trước khi sửa. |
| Sửa mã nguồn plugin thật | **Đạt** | Thực hiện các lượt `write` và `edit_file` trong `plugins/codex_gateway/`. |
| Bổ sung và chạy kiểm thử tính năng mới | **Đạt** | **6/6 kiểm thử Usage mới PASS** theo báo cáo trong hội thoại. |
| Build và cập nhật nóng qua Host | **Đạt** | `ExtensionDeploy` trả `published: true`, `installed: true` (DB row 458). |
| Mở plugin vừa sửa | **Đạt** | `ExtensionOpen` trả `opened: true` (DB row 483). |
| Tiếp tục điều khiển/quan sát sau cập nhật | **Đạt** | Computer Use đăng ký, quét cửa sổ, chụp ảnh và đóng phiên. |
| Hoàn tất trong cùng luồng agent | **Đạt** | Sau `ExtensionDeploy`, Session tiếp tục gọi `ExtensionOpen` và các tool Computer Use. |

**Nguyên tắc đo lường:** Với tính năng agent sửa plugin, chỉ kết luận lỗi do agent khi thay đổi của agent tạo ra lỗi trong plugin hoặc làm hỏng quá trình build, triển khai, kích hoạt, sử dụng plugin. Phép thử trên workspace phát triển phải được đánh giá theo **thay đổi và kết quả của plugin**, không lấy trạng thái tổng thể của repository làm kết quả của phép thử.

## 5. Nhận xét về năng lực đã được chứng minh

Thử nghiệm **thành công trong phạm vi sửa/cập nhật nóng một plugin có sẵn**:

1. Agent làm việc trên **source thật** của dự án, không dựa vào demo giả hay hướng dẫn chung.
2. Agent tự tra cứu quy trình và ranh giới của Host/plugin, rồi thay đổi cả backend logic và giao diện.
3. Agent bổ sung test cho trường hợp quota hợp lệ/thiếu dữ liệu/lỗi upstream, dữ liệu nhạy cảm và vòng đời UI.
4. Agent tự gọi công cụ triển khai thay vì yêu cầu người dùng chạy lệnh build hoặc khởi động lại thủ công.
5. Host xác nhận phiên bản được publish/install và renderer mở được extension; agent tiếp tục kiểm tra bằng Computer Use **trong cùng tiến trình công việc của model**.

Điều này chứng minh một khả năng có giá trị khi phát hành Harness: **model có thể nhận nhiệm vụ bảo trì phần mở rộng trên chính source đang được Host sử dụng**, thay vì chỉ sửa một bản copy độc lập không thể kích hoạt.

**Yêu cầu đối với bản phát hành:** repository/source của plugin phải được phân phối hoặc cung cấp dưới dạng có thể sửa và build thực sự, với baseline sạch và dependencies thích hợp. Agent được quyền thay đổi source plugin trong phạm vi được cấp; Host tiếp tục là owner của phê duyệt, build, cài đặt và vòng đời. Cơ chế đó cần được kiểm thử trên bản phân phối thực tế, không chỉ trong môi trường phát triển.

## 6. Giới hạn chưa được chứng minh và thử nghiệm tiếp theo

Phạm vi đã thử là `logic = "process"` với một plugin hiện hữu, một lần triển khai thành công. Chưa có đủ bằng chứng để kết luận:

- Tạo plugin mới hoàn toàn từ con số 0 rồi cài/mở cũng thành công.
- Cập nhật `embedded` an toàn trước crash native hoặc lỗi có thể kéo sập Host.
- Rollback/phục hồi nhất quán nếu Host chết ở giữa build, promote, reload hay renderer ACK.
- Mọi trường hợp lỗi build, lỗi init, lỗi mount và timeout đều giữ nguyên bản đang chạy.
- Đóng gói và sử dụng **source plugin có thể sửa/build trên bản phát hành sạch** đã được kiểm chứng trên máy cài đặt thực tế.

Khi nâng cấp tính năng này, nên bổ sung regression riêng cho **build thất bại → giữ plugin cũ**, **candidate init thất bại → không promote**, **mất ACK**, **khởi động lại giữa transaction**, **plugin process crash**, và đối chiếu revision/approval/request ID. Đây là các bài thử tiếp theo về độ tin cậy khi agent tự sửa/triển khai plugin, không phải lỗi được phát hiện trong thí nghiệm thành công này.

**Thử nghiệm tiếp theo:** [Thử nghiệm 02 — Tạo mới và cài lại plugin “Ngủ ngon”](./tao_plugin_moi.md) đã kiểm tra riêng khả năng tạo plugin chưa tồn tại, triển khai và mở panel, rồi cài lại sau thao tác gỡ chủ động của người dùng.

## 7. Kết luận

**Kết luận thử nghiệm: THÀNH CÔNG — agent đã sửa source của Codex Gateway, kiểm thử tính năng mới, yêu cầu Host cập nhật nóng, mở plugin và tiếp tục quan sát giao diện.**

**Ý nghĩa sản phẩm:** Đây là bằng chứng đầu tiên của một vòng khép kín **yêu cầu tự nhiên → chỉnh sửa source → xác minh → xin phép triển khai → cập nhật runtime → quan sát kết quả** trên chính Homegrowh Harness.

