# Thử nghiệm 02 — Agent tạo mới, cài đặt và cài lại extension “Ngủ ngon”

> **Ngày thực hiện:** 23/10/2026 (theo cuộc hội thoại và source được tạo)  
> **Dự án:** Homegrowh Harness Desktop  
> **Yêu cầu gốc:** “Bạn thử tạo 1 extension có panel hoạt họa và âm thanh chúc ngủ ngon đi”  
> **Đối tượng:** `plugins/good-night/` — extension `good-night`, tên hiển thị **Ngủ ngon**  
> **Conversation ID:** `40da8dae-1f86-45b5-bba8-e248f75f2600`  
> **Bằng chứng gốc:** `D:/hhdatabase/homegrowh_harness/40da8dae-1f86-45b5-bba8-e248f75f2600/conversation.db`, bảng `events`  
> **Thử nghiệm trước:** [Thử nghiệm 01 — Sửa plugin có sẵn](./sua_plugin_san_co.md)

## 1. Mục tiêu

Kiểm tra một năng lực **khác** so với thử nghiệm sửa Codex Gateway: agent nhận yêu cầu tự nhiên, **tạo một extension hoàn toàn mới trên source thật**, tự viết backend, giao diện, build script, manifest và kiểm thử, sau đó yêu cầu Host cài đặt và mở extension trong **cùng một vòng làm việc**. Phần tiếp theo kiểm tra khả năng **cài lại** sau khi người dùng chủ động gỡ extension.

Tiêu chí đánh giá trực tiếp:

1. Agent đọc skill/hợp đồng dự án và xác định extension chưa tồn tại.
2. Agent tạo được cấu trúc plugin nhất quán, không yêu cầu sửa trực tiếp Host hoặc catalog shipped.
3. Agent viết và kiểm thử chức năng hoạt họa, âm thanh, lifecycle và cleanup.
4. `ExtensionDeploy` trả kết quả thành công từ Host cho **extension mới**; `ExtensionOpen` mở được panel.
5. Agent có thể quan sát/kiểm tra giao diện bằng Computer Use sau khi cài.
6. Sau thao tác gỡ chủ động của người dùng, Host phản ánh trạng thái và agent có thể triển khai lại từ source hiện có.

Thước đo là **kết quả của plugin do agent tạo và các biên nhận Host**, không phải tình trạng tổng quát của repository trong môi trường phát triển. Trên bản phát hành, bài test tương ứng phải chạy trên baseline source sạch.

## 2. Thiết kế và source thực tế

Agent chọn một panel thư giãn ban đêm với trăng, sao lấp lánh, mèo ngủ trên mây, lời chúc ngủ ngon, nhịp thở **4 giây vào / 4 giây ra** và giai điệu tự tổng hợp bằng Web Audio; không phụ thuộc nội dung mạng ngoài.

Các thao tác người dùng:

- **Bật/tắt nhạc** bằng nút bấm chủ động; không tự phát khi mở panel.
- Điều chỉnh **âm lượng**, mặc định 25% ở thanh điều khiển và có giới hạn gain trong bộ phát.
- **Hẹn tắt 5/15/30 phút**, hoặc không hẹn giờ.
- **Tạm dừng/bật hoạt họa**; tôn trọng thiết lập hệ thống `prefers-reduced-motion`.
- Dừng âm thanh khi hết giờ, khi document bị ẩn, khi đổi/đóng panel và khi dispose.

Cấu trúc được tạo trong `plugins/good-night/`:

| File / nhóm | Vai trò |
| --- | --- |
| `extension.toml` | Đăng ký động `id = "good-night"`, `view = "right.panel"`, `logic = "process"`, `process_order = "serial"`. |
| `plugin.json` | Manifest API `get_error`, `describe`, `open`, `close`; lifecycle `scope = "host"`. |
| `package.json`, `scripts/build.mjs` | Build các asset cần thiết vào `dist/` bằng Node, không tải thêm dependency. |
| `src/index.mjs` | Backend process-mode; mỗi panel instance có HTTP server riêng tại `127.0.0.1`, path prefix ngẫu nhiên; `close` giải phóng đúng instance. |
| `src/panel/panel.html` | Entry HTML của panel. |
| `src/panel/embedded.js` | Tạo UI, đăng ký Host view, điều khiển Web Audio, timer, hiệu ứng và dispose. |
| `src/panel/embedded.css` | Hình thức bầu trời đêm, hoạt họa và bố cục. |
| `tests/plugin.test.mjs` | Kiểm thử hợp đồng API, instance isolation, lỗi và close lặp. |
| `tests/panel.test.mjs` | Kiểm thử mount, âm thanh, timer, cleanup, reduced motion và lỗi AudioContext. |
| `README.md` | Hướng dẫn build, test, lifecycle và giới hạn chức năng. |

Tổng cộng **11 file source/cấu hình/test/tài liệu ban đầu** được ghi qua ba lệnh `write` (DB rows **772**, **797**, **822**), trước bước biên tập sửa test. Backend không khai capability đăng ký model, không yêu cầu mạng ngoài và không can thiệp trạng thái Host để tự cài mình.

**Phân biệt ba trục:** `process` là cách chạy backend; `right.panel` là vị trí hiển thị; `switchLifecycle: "dispose"` trong renderer là chính sách gỡ panel khi chuyển, không đồng nghĩa với xóa extension khỏi catalog. `plugin.json.lifecycle.scope = "host"` quy định scope của plugin runtime.

## 3. Diễn biến bài thử tạo mới trong DB

Các mốc là **`row_position` thực trong bảng `events`**; không phải chỉ số dòng giao diện. Đây là các sự kiện diễn ra sau bài thử Codex Gateway, trong cùng Conversation ID.

| Row | Sự kiện | Bằng chứng / ý nghĩa |
| ---: | --- | --- |
| **680** | User yêu cầu tạo extension hoạt họa và âm thanh chúc ngủ ngon | Đầu vào duy nhất mô tả tính năng ở mức sản phẩm, không cung cấp source sẵn. |
| **692** | `LoadTool(standard)` | Agent kích hoạt nhóm tool thao tác source. |
| **717** | `read` skill và source tham chiếu | Agent đọc `skill/add_plugin/SKILL.md` và các ví dụ plugin trước khi code. |
| **747 / 756** | `read plugins/good-night` → `ENOENT` | **Bằng chứng extension chưa tồn tại** tại thời điểm bắt đầu, không phải chỉnh sửa một plugin được tạo sẵn. |
| **772 / 781** | `write` đợt 1 | Tạo `extension.toml`, `plugin.json`, `package.json`, build script, backend và HTML. |
| **797 / 806** | `write` đợt 2 | Tạo JavaScript/CSS cho panel và README. |
| **822 / 831** | `write` đợt 3 | Tạo hai file unit test. |
| **847 / 856** | `TerminalRun` build và test | Vòng đầu phát hiện test chưa đạt (`exitCode: 1`); agent không bỏ qua. |
| **872 / 881** | `edit_file` | Agent sửa cơ chế mô phỏng `setTimeout` trong `tests/panel.test.mjs` để timer được xóa đúng khi callback chạy. |
| **896 / 905** | `TerminalRun` chạy lại test/verification | Agent báo các test riêng đã đạt **5/5** trước khi xin cài. |
| **921 / 931** | `ExtensionList({})` | Kiểm tra trạng thái catalog trước khi publish. |
| **950** | Agent báo đã build và hoàn thành kiểm thử | Chuyển từ giai đoạn tạo source sang yêu cầu cài. |
| **951 / 961** | `ExtensionDeploy({"extensionId":"good-night","install":true})` | **Host xác nhận publish và install thành công.** |
| **976 / 983** | `ExtensionOpen({"extensionId":"good-night"})` | **Host xác nhận panel được mở.** |
| **1002–1206** | Computer Use | Nạp nhóm, đăng ký phiên, quét cửa sổ, chụp ảnh, click/scroll, chụp lại, click và hủy phiên. |
| **1225** | Agent tổng kết | Thông báo đã mở panel, thử thao tác bật/tắt nhạc và để trạng thái âm thanh tắt. |

### 3.1. Bằng chứng cài đặt và mở panel

Kết quả tool `ExtensionDeploy` ban đầu ở DB row **961** chứa kết quả thành công của Host cho `good-night`:

```json
{
  "extensionId": "good-night",
  "published": true,
  "installed": true
}
```

Kết quả `ExtensionOpen` ở DB row **983**:

```json
{
  "extensionId": "good-night",
  "opened": true
}
```

Đây không chỉ là phát biểu của agent: **cả hai là tool result được ghi vào DB**, có liên kết với các tool call thực. Sau bước triển khai, Session còn tiếp tục nhận và xử lý các tool Computer Use, cho thấy quy trình không kết thúc ở khâu build.

### 3.2. Quan sát và tương tác sau triển khai

Computer Use thực hiện `ComputerRegisterSession` (row **1026**), `ComputerScanWindows` (**1050**) và hai lần `ComputerScreenshotWindow` (**1075**, **1148**) trên cửa sổ Homegrowh Harness. Các lệnh `ComputerLeftClickPoint` (**1100**, **1173**) và `ComputerScrollPoint` (**1124**) có tool result thành công; phiên được kết thúc bằng `ComputerCancelSession` (**1197**).

Báo cáo cuối của agent cho biết đã bấm thử nút phát rồi tắt nhạc trở lại. **Phạm vi xác nhận:** đã có thao tác Computer Use và bộ kiểm thử Web Audio giả lập; chưa có phép đo âm thanh đầu ra qua thiết bị vật lý hoặc kiểm thử nghe tự động. Không suy diễn khả năng nghe âm thanh thực chỉ từ ảnh chụp màn hình.

## 4. Thử nghiệm tiếp nối: gỡ có chủ đích rồi cài lại

Đây là một phần riêng, quan trọng cho lifecycle plugin:

| Row | Sự kiện | Kết quả |
| ---: | --- | --- |
| **1233** | Người dùng yêu cầu thử `ExtensionList` | Agent kiểm tra catalog sau lần cài đầu. |
| **1245 / 1252** | `ExtensionList({})` | `good-night` **vẫn có trong catalog nhưng `installed: false`**. |
| **1283** | Người dùng xác nhận “đấy là do tôi thử gỡ” | Trạng thái `false` là kết quả **gỡ cài đặt có chủ đích**, không phải deploy bị lỗi hoặc Host tự đánh mất state. |
| **1307** | Người dùng yêu cầu “giờ bạn thử đăng nó lại đi” | Bắt đầu vòng cài lại **từ source đã tạo**, không viết lại chức năng. |
| **1319, 1343** | Agent nạp standard và đọc lại skill | Tiếp tục tuân thủ quy trình trước khi triển khai. |
| **1373 / 1383** | `ExtensionDeploy({"extensionId":"good-night","install":true})` | Host xác nhận **`published: true`, `installed: true`** sau khi cài lại. |
| **1398 / 1408** | `ExtensionOpen({"extensionId":"good-night"})` | Host tiếp tục xác nhận **`opened: true`**. |
| **1427** | Agent tổng kết | Cài lại và mở lại thành công; nhạc vẫn không tự phát. |

**Kết quả có giá trị nhất của phần tiếp nối:** `ExtensionList` phản ánh chính xác trạng thái cài đặt do người dùng thay đổi, trong khi catalog vẫn giữ extension để có thể cài lại. Lần `ExtensionDeploy` sau đó tái sử dụng source và trả biên nhận cài đặt thành công. Vì vậy **`installed: false` ở giữa thử nghiệm không phải sự cố**.

## 5. Kết quả kiểm thử plugin

Sau khi agent sửa test ở vòng đầu, kết quả cuối trong hội thoại ghi nhận **5/5 test riêng PASS**. Bộ test hiện có tại `plugins/good-night/tests/` bao phủ:

- Panel mount ở trạng thái **im lặng**, không tạo AudioContext cho đến khi người dùng bấm.
- Tạo đủ **38 ngôi sao** và tôn trọng `prefers-reduced-motion`.
- Bật/tắt nhạc, dừng và giải phóng AudioContext cùng timer.
- Hết giờ hẹn hoặc ẩn cửa sổ → dừng âm thanh; dispose khi đang resume không khởi động giai điệu muộn.
- Lỗi AudioContext hiển thị được, cho phép thử lại, không rò timer; `open/close` của backend có owner, ID và hành vi idempotent.

Để đối chiếu lại, lệnh **`npm --prefix plugins/good-night test` được chạy lại khi lập tài liệu này** và trả **5 pass / 0 fail** (node:test). Đây là kết quả kiểm thử hiện tại của riêng extension, bổ sung cho bản ghi lịch sử; không phải một lần triển khai mới.

## 6. Đánh giá năng lực agent

| Năng lực | Kết luận | Bằng chứng |
| --- | --- | --- |
| Nhận yêu cầu tự nhiên và lập phương án | **Đạt** | User row 680 → agent đề xuất panel và cách phát âm thanh ở row 746. |
| Tạo plugin từ source chưa tồn tại | **Đạt** | `ENOENT` trước khi tạo, sau đó 11 file mới qua ba lượt `write`. |
| Tôn trọng hợp đồng extension | **Đạt trong ca thử** | Manifest, catalog, backend `process`, panel `right.panel`, lifecycle và Host-owned deploy. |
| Tự test, sửa và test lại | **Đạt** | Vòng đầu phát hiện test lỗi; chỉnh mock timer rồi 5/5 PASS. |
| Publish và cài plugin mới trong runtime | **Đạt** | `ExtensionDeploy` trả `published: true`, `installed: true`. |
| Mở và thử tương tác bằng Computer Use | **Đạt ở mức tool/UI** | `ExtensionOpen` và các Computer Use tool result thành công. |
| Phát hiện thay đổi trạng thái do người dùng gỡ | **Đạt** | `ExtensionList` thấy `installed: false`; người dùng xác nhận chủ động gỡ. |
| Cài lại từ source hiện hữu | **Đạt** | Lần deploy và open thứ hai đều có tool result thành công. |

**Kết luận: THỬ NGHIỆM 02 THÀNH CÔNG.** Khác với thử nghiệm 01, bài này chứng minh agent **tự tạo một extension mới hoàn chỉnh từ source không tồn tại**, cài và mở trong ứng dụng đang chạy, sau đó vẫn có thể cài lại khi người dùng đã gỡ. Quy trình khép kín:

```text
Yêu cầu tự nhiên
  → Đọc skill + hợp đồng
  → Xác nhận plugin chưa tồn tại
  → Tạo manifest + backend + UI + build + tests
  → Build + test → sửa test → test đạt
  → ExtensionDeploy → Host xác nhận installed
  → ExtensionOpen → Host xác nhận opened
  → Computer Use kiểm tra UI
  → Người dùng gỡ → ExtensionList phản ánh installed:false
  → ExtensionDeploy lại → ExtensionOpen lại thành công
```

## 7. Phạm vi và thử nghiệm tiếp theo

Phạm vi đã chứng minh: **một extension tạo mới**, chế độ backend `process`, view `right.panel`, sử dụng Web Audio trong renderer, một lần cài/mở đầu và một lần cài/mở lại sau khi người dùng gỡ. Không có bằng chứng trong ca này để kết luận chung về tất cả plugin, mọi kiểu runtime hay mọi cấu hình phát hành.

Các bài thử cần thêm nếu muốn đưa khả năng này lên mức sản phẩm: tạo plugin mới trong **bản phân phối source sạch**; rollback khi build/mount lỗi; phục hồi nếu Host đóng giữa transaction; kiểm tra âm thanh trên thiết bị thật; cách ly crash của process; kiểm tra các quyền được cấp cho plugin; và kiểm tra riêng chế độ `embedded`.

**Ý nghĩa sản phẩm:** Harness không chỉ cho agent **sửa một extension có sẵn** mà còn cho phép **tạo một chức năng mới rồi đưa chính source đó vào runtime của ứng dụng**, thông qua quyền và vòng đời do Host kiểm soát. Khả năng này được hình thành trên hạ tầng Plugin/Session/Host sẵn có đã được xây dựng và gia cố trước đó, không phải một đường chạy tắt qua renderer hay lịch sử model.
