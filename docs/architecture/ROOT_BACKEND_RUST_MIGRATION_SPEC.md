# ROOT BACKEND TYPESCRIPT → RUST — SPEC CHUYỂN ĐỔI

**Trạng thái:** BẢN NHÁP ĐANG PHỎNG VẤN — chưa đủ quyết định để triển khai.

**Cập nhật:** 2026-11-23.

**Tiến độ phỏng vấn:** 05 quyết định đã xác nhận; các câu hỏi tiếp theo chưa được phỏng vấn.

**Tài liệu tham chiếu phương pháp:** `tong_hop_phong_van_kien_truc_root_chat_backend(3).md` (biên bản phỏng vấn kiến trúc Root/Chat được cung cấp trong hội thoại). Bản spec này dùng cách ghi **câu hỏi → tiền đề → câu trả lời → kết luận → hệ quả**, không coi các lựa chọn chưa được người dùng xác nhận là quyết định.

> **Mục tiêu:** Chuyển riêng **phần triển khai Root Backend hiện tại từ TypeScript/Node.js sang Rust**, giữ nguyên hành vi và giao thức với Chat, Session Native C++ và dữ liệu hiện có. Đây là việc thay implementation, **không phải** dự án viết lại C++ Session engine hoặc thiết kế lại kiến trúc Root/Chat.

---

## I. Quyết định phỏng vấn đã chốt

### PH-01 — Phạm vi chuyển đổi: chỉ Root Backend

**Câu hỏi được đặt ra:** Có viết lại toàn bộ Root kể cả Session engine C++ thành Rust, hay chỉ chuyển Root Backend TypeScript sang Rust và giữ C++ engine?

**Phản hồi của người dùng (nguyên văn):**

> root backend thôi, root backend giờ là typescript, mà typescript vẫn giao tiếp đc với c++ suy ra có thể thay riêng backend root sang rust

**Tiền đề:** Root TypeScript đã giao tiếp được với Native C++ qua ranh giới giao thức; Rust có khả năng thay client/orchestrator phía Root mà không đòi viết lại phần Native.

**Kết luận — ĐÃ CHỐT:**

- **Trong phạm vi:** thay implementation TypeScript/Node.js của Root Backend và các phần phụ thuộc TypeScript thực sự phải được Root đảm nhiệm khi chạy bằng Rust.
- **Ngoài phạm vi:** viết lại `package/sessions_v2` C++, Session Native executable, Model Protocol DSL và cơ chế EventPort phía Native; viết lại Chat Backend, renderer, các thành phần tool/permission/repository thuộc Chat.
- Root Rust giao tiếp trực tiếp với các Native executable/C++ hiện hữu, **không duy trì một Root TypeScript/Node.js trung gian** chỉ để chuyển tiếp lệnh Native.
- Chỉ khác ngôn ngữ và cách triển khai bên trong Root; không chuyển ownership của các chức năng Chat sang Root.

**Nguồn mã cần đối chiếu khi triển khai:** `backend/src/root_backend.public.ts`, `lib/session-runtime-v2/src/session_api.public.ts`, `package/sessions_v2/`, `backend/README.md`.

### PH-02 — Giao thức bên ngoài Root: giữ nguyên

**Câu hỏi được đặt ra:** Nếu TypeScript đang điều khiển C++ qua giao thức hiện có, có cần thay đổi C++ hoặc API Chat/Root khi chuyển sang Rust không? Có giữ nguyên giao thức Native IPC và hợp đồng HTTP/SSE giữa Chat và Root, chỉ thay implementation hay không?

**Phản hồi của người dùng (nguyên văn):**

> đúng chỉ thay phần triển khai

**Kết luận — ĐÃ CHỐT:**

- Root Rust là **drop-in replacement về hợp đồng và hành vi** của Root TypeScript.
- **Chat ↔ Root:** giữ nguyên các endpoint, payload, response/error contract, HTTP semantics, SSE event contract và hành vi replay/ordering mà các client hiện tại tiêu thụ.
- **Root ↔ Session Native C++:** giữ nguyên IPC transport/wire format và toàn bộ lệnh, sự kiện, định danh, handshake, lifecycle semantics hiện hành; Rust triển khai phía client.
- Không yêu cầu sửa Chat Backend hoặc Native C++ **chỉ vì thay đổi ngôn ngữ của Root**.
- Không nhân cơ hội port để đổi kiến trúc tool execution, quyền, luồng Tool Result, event hoặc boundary đã xác lập.

**Các bề mặt đối chiếu bắt buộc:** `backend/src/root_http.ts`, `backend/src/root_api_wire.contract.ts`, `backend/src/root_event_stream.ts`, `backend/src/root_backend.public.ts`, `lib/session-runtime-v2/src/commands.contract.ts`, `lib/session-runtime-v2/src/session_api.public.ts`, `package/sessions_v2/executable/runtime/command.cpp`.

**Phép thử suy ra từ quyết định:** Các luồng client và Native đã được kiểm thử với Root TypeScript phải chạy lại được với Root Rust mà không sửa client hoặc Native để thích nghi với giao thức mới. Phải bao gồm Send, tool call/result, cancellation, pause/resume, streaming, completion, SSE reconnect/replay và lỗi.

### PH-03 — Dữ liệu: ưu tiên A, chỉ dùng migration B nếu cần

**Câu hỏi được đặt ra:** Root Rust có bắt buộc đọc/ghi trực tiếp toàn bộ dữ liệu hiện có do Root TypeScript tạo ra, không migration (A), hay cho phép một lần migration sang schema/format mới (B)?

**Phản hồi của người dùng (nguyên văn):**

> tôi chọn ưu tiên A nhưng có thể dùng B nếu cần

**Kết luận — ĐÃ CHỐT:**

- **Phương án mặc định A:** Root Rust đọc/ghi trực tiếp catalog và dữ liệu hội thoại hiện có; ưu tiên giữ nguyên SQLite schema, các định dạng trên đĩa và cách ghi/đọc của Root TypeScript.
- **Phương án dự phòng B:** chỉ sử dụng migration nếu khi đối chiếu mã và chạy thử có **nhu cầu kỹ thuật thực tế** không thể giải quyết hợp lý bằng adapter tương thích. Không được tự động chọn B vì dễ viết Rust hơn.
- Việc chấp nhận khả năng dùng B **không đồng nghĩa đã chấp thuận** bất kỳ thay đổi schema hoặc script migration cụ thể nào.

**Điều kiện an toàn đề xuất cho B — CHƯA CHỐT CHI TIẾT:** phải nêu rõ giới hạn của A, dữ liệu nào đổi, cơ chế backup/kiểm tra toàn vẹn, migration có thể chạy lại an toàn, xử lý lỗi giữa chừng, rollback/recovery và bài thử với DB cũ. Những điều kiện triển khai này cần được xác nhận ở lần phỏng vấn sau nếu B thực sự trở nên cần thiết.

**Bề mặt kiểm tra:** `backend/src/backend/catalog.ts`, `lib/conversation-store/src/store_api.database.support_public.ts`, `lib/conversation-store/src/store_api.public.ts`, `package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.ts`. Bao gồm catalog, conversation database, event records, receipts, display cache, terminal streams, lịch sử và crash recovery. Chưa khẳng định mọi chi tiết serialization của TypeScript tương thích sẵn với Rust; phải kiểm chứng.

### PH-04 — Mô hình quản lý tiến trình Native: bảo toàn hiện trạng

**Tiền đề:** Root TypeScript hiện quản lý Native runtime tồn tại lâu dài, reuse theo conversation và điều khiển Session qua nhiều Send.

**Câu hỏi:** Khi port sang Rust, có bắt buộc giữ nguyên **cách quản lý tiến trình/lease** như implementation TypeScript hiện tại, hay chỉ bắt buộc giữ **hành vi quan sát được** từ Chat và Native?

- **A — bảo toàn mô hình nội bộ:** giữ cách khởi chạy, đăng ký, reuse, lease, close và quản lý tiến trình Native hiện hành.
- **B — được tổ chức lại bên trong:** có thể thay đổi process manager phía Rust nhưng phải giữ session continuity, terminal, thứ tự sự kiện, cancel/pause/resume, tool execution, shutdown/recovery và contract bên ngoài.

**Phản hồi của người dùng (nguyên văn):**

> **A. Giữ nguyên mô hình quản lý tiến trình hiện tại**
>
> Rust thay TypeScript nhưng vẫn giữ cách khởi tạo, đăng ký, tái sử dụng, điều khiển và giải phóng các tiến trình Native như cũ. Đây là cách ít rủi ro nhất cho giai đoạn chuyển đổi.
>
> tôi chọn cái này

**Kết luận — ĐÃ CHỐT:**

- Chọn **A**: Root Rust thay Root TypeScript trong việc **khởi tạo, đăng ký, tái sử dụng, điều khiển và giải phóng** các Native runtime/process; không tái thiết kế cách quản lý process/lease trong lần chuyển đổi này.
- Giữ chính sách runtime tồn tại lâu dài, gắn với conversation, có thể được tái sử dụng giữa các Send như hiện tại.
- Giữ nguyên điều kiện tạo/đóng runtime, ownership và cleanup; giữ các luồng cancel, pause, resume, failure và shutdown đi qua cùng các trạng thái tương đương.
- Nếu khác biệt do cơ chế ngôn ngữ buộc phải đổi cách viết code, không được dùng khác biệt đó để thay đổi **mô hình quản lý tiến trình** đã chốt.

**Hệ quả đối với implementation và kiểm thử:** Đối chiếu `lib/session-runtime-v2/src/session_api.public.ts` và các nơi Root quản lý `residentRuntimes`/`active` trong `backend/src/root_backend.public.ts`. Viết test theo dõi spawn, handshake, đăng ký, reuse qua nhiều Send, release, crash, cancel và shutdown nhằm chứng minh không tạo thêm/đóng sớm tiến trình Native ngoài chính sách hiện tại.

### PH-05 — Phạm vi hệ điều hành: ưu tiên Windows

**Câu hỏi được đặt ra:** Khi chuyển Root Backend sang Rust, có giới hạn triển khai cho Windows trước (A), hay thiết kế hỗ trợ đa hệ điều hành ngay từ đầu (B)?

- **A — Windows trước:** triển khai tương thích hoàn toàn với cơ chế giao tiếp Native C++ hiện tại trên Windows; không mở rộng đa nền tảng trong đợt chuyển đổi này.
- **B — đa nền tảng từ đầu:** thiết kế Root Rust hỗ trợ thêm hệ điều hành khác, dù vẫn yêu cầu tương thích Windows.

**Phản hồi của người dùng (nguyên văn):**

> chọn A

**Kết luận — ĐÃ CHỐT:**

- Chọn **A**: phạm vi nghiệm thu Root Rust đợt đầu là **Windows**.
- Ưu tiên tương thích trực tiếp với transport/IPC Native và cơ chế quản lý tiến trình đang hoạt động trên Windows; không yêu cầu tạo transport mới, abstraction đa nền tảng hoặc hỗ trợ Linux/macOS trong đợt migration.
- Việc chỉ nhắm Windows **không cho phép** thay đổi wire protocol, lifecycle Native hoặc hợp đồng HTTP/SSE đã chốt tại PH-02 và PH-04.

**Hệ quả đối với implementation và kiểm thử:** Chạy parity/integration trên Windows với C++ Native executable hiện có; kiểm tra đặc biệt việc spawn, đường dẫn Windows, Native IPC handshake, lỗi kết nối, hủy tiến trình và cleanup. Đa nền tảng là phạm vi tương lai, không phải điều kiện hoàn thành đợt này.

---

## II. Ranh giới kỹ thuật và phạm vi kiểm kê

Đây là **danh sách nguồn mã cần phân tích**, không phải thiết kế module Rust đã được duyệt:

| Miền Root cần có implementation Rust | Nguồn hiện tại cần đối chiếu | Nguyên tắc chuyển đổi |
| --- | --- | --- |
| API HTTP, xác thực, body, lỗi | `backend/src/root_http.ts`, `backend/src/root_api_wire.contract.ts` | Contract không đổi |
| SSE và cursor/replay | `backend/src/root_event_stream.ts` | Event, thứ tự và reconnect không đổi |
| Điều phối Send/Session, lifecycle và state | `backend/src/root_backend.public.ts`, `package/chat-workspace/internal/session/src/session.public.ts` | Root ownership và quan sát từ client không đổi |
| Client kết nối Native C++ | `lib/session-runtime-v2/src/` | Giữ nguyên giao thức Native |
| Tool request/progress/result routing | `backend/src/backend/root_tool_execution_bridge.ts`, `backend/src/backend/tool_dispatch_broker.ts` | Không chuyển Tool Executor/permissions sang Root |
| Event dispatcher và delivery/checkpoint | `package/chat-workspace/internal/event_dispatcher/src/` | Bảo toàn event, receipt và finalization semantics |
| Catalog, SQLite và persistence | `backend/src/backend/catalog.ts`, `lib/conversation-store/src/` | Ưu tiên đọc/ghi dữ liệu cũ trực tiếp |
| Startup, config, packaging | `backend/scripts/`, `backend/src/backend/config.ts` | Không yêu cầu Node.js làm Root runtime; giữ hợp đồng khởi chạy bên ngoài nếu thuộc Root |

**Ngoài phạm vi phải giữ nguyên ownership:** Chat quản lý repository/permission/model catalog/local Tool Executor; C++ Session engine và Native EventPort tiếp tục là chủ thể Native. Không được diễn giải việc một thư viện TypeScript đang nằm trong dependency graph của Root thành yêu cầu viết lại toàn bộ thư viện hoặc sản phẩm khác: chỉ phần runtime Root thực sự sử dụng mới nằm trong migration.

## III. Tiêu chí kiểm chứng ban đầu (suy ra từ 5 quyết định)

1. **Parity giao thức:** chạy cùng bộ fixture/API-contract trên Root TS và Root Rust; không cần sửa Chat/Native. Kiểm tra cả failure path, không chỉ happy path.
2. **Parity lifecycle và event:** Send, user inclusion, Native EOF, checkpoint/seal, `send_finished`, tool result/retry, pause/resume/cancel và SSE replay giữ nguyên điều kiện/ordering hiện hành. Không coi EOF Native là đồng nghĩa UI đã render xong.
3. **Parity dữ liệu:** mở một bản sao dữ liệu Root TS thực tế bằng Root Rust, kiểm tra đọc/ghi/khởi động lại và kiểm tra tính toàn vẹn. Migration không phải đường khởi động mặc định.
4. **Phân tách runtime:** Root Rust vận hành không nhờ tiến trình Node/TypeScript làm cầu nối cho Native; Chat và C++ không cần port.
5. **Parity process lifecycle:** quan sát được khởi tạo/đăng ký/reuse runtime giữa các Send, điều khiển và cleanup theo đúng mô hình Root TypeScript, không biến runtime per-conversation thành runtime per-Send hoặc thay đổi cơ chế lease.
6. **Phạm vi hệ điều hành:** chứng minh giao thức IPC và vòng đời Native chạy đúng trên Windows; không đòi kiểm thử hoặc triển khai thêm Linux/macOS cho lần chuyển đổi này.

Các tiêu chí trên là **yêu cầu kiểm chứng dẫn xuất** từ các quyết định, chưa phải chứng nhận rằng parity đã đạt. Chưa thực hiện sửa mã, migration hoặc chạy bộ test xác nhận Rust.

## IV. Sổ quyết định

| ID | Nội dung | Trạng thái |
| --- | --- | --- |
| PH-01 | Chỉ chuyển Root Backend TS/Node sang Rust, giữ Session Native C++ và Chat | **ĐÃ CHỐT** |
| PH-02 | Giữ nguyên giao thức Native IPC và HTTP/SSE Chat–Root; chỉ thay implementation | **ĐÃ CHỐT** |
| PH-03 | Dữ liệu ưu tiên tương thích trực tiếp A; B chỉ khi thực sự cần | **ĐÃ CHỐT CÓ ĐIỀU KIỆN** |
| PH-04 | Giữ nguyên mô hình quản lý tiến trình Native hiện tại (A), gồm spawn/register/reuse/control/release | **ĐÃ CHỐT** |
| PH-05 | Ưu tiên Windows; chưa yêu cầu hỗ trợ đa nền tảng trong lần chuyển đổi Root Rust đầu tiên | **ĐÃ CHỐT** |

**Quy tắc cập nhật:** Mỗi câu hỏi tiếp theo phải ghi nguyên ý trả lời và thay đổi trạng thái trong bảng trước khi phát triển spec; không tự chốt các phương án chưa được xác nhận.
