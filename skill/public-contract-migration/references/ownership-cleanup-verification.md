# Ownership Cleanup & Negative Architecture Verification — không port legacy sai trách nhiệm

Đi kèm [SKILL.md](../SKILL.md) và [DAG-driven verification](dag-driven-verification.md). Đây là **điều kiện bắt buộc tại tất cả G0–G6**, không phải công đoạn dọn code ở cuối. Mục tiêu là **Contract Preservation + Ownership Enforcement + Legacy Elimination**.

## 1. Quy tắc xác định trách nhiệm

Chỉ bảo toàn contract mà **owner/caller thực tế và ràng buộc thiết kế đã chốt** còn công nhận. **Source đang tồn tại hoặc chạy thành công không tự biến thành contract hợp lệ**. Không tái dựng một legacy API, quyền/endpoint hoặc quản lý state của owner cũ chỉ vì mã và test của nó còn ở repository.

| Phân loại | Ý nghĩa | Được đưa vào Knowledge Package để tái tạo? | Kiểm chứng |
| --- | --- | --- | --- |
| `KEEP` | Contract hợp lệ, thuộc owner mục tiêu | **Có**, với evidence chính thức | Positive parity A/B/C, lifecycle, substitution |
| `TRANSFER` | Chức năng đã thuộc owner mới; consumer cũ cần di chuyển | **Không** ở Public cũ; chỉ ghi forbidden edge/owner mới | Consumer migration + negative checks ở owner cũ + positive checks owner mới |
| `REMOVE` | Dead/duplicate/obsolete hoặc sai ownership, không còn consumer hợp lệ | **Không** | Chứng minh không còn implementation/entrypoint/quyền/runtime path |
| `TRANSITION` | Consumer thật còn phụ thuộc tạm thời, có điều kiện tháo bỏ đã chốt | Không là trách nhiệm lâu dài; chỉ boundary adapter có hạn, nếu được chấp thuận | Deadline/exit criteria + kiểm chứng đã tháo trước COMPLETE |
| `UNKNOWN/BLOCKED` | Contract/owner/consumer chưa xác thực | **Không mặc định KEEP** | Điều tra source + consumer + oracle, dừng gate liên quan |

**Không tự xóa public contract được sử dụng** mà chưa có tuyến chuyển consumer hợp lệ. Nếu không thể bảo toàn cả contract chính thức và chuyển owner trong một lần, báo blocker rõ, **không giả vờ legacy là cần thiết vĩnh viễn**.

## 2. Ownership & Legacy Removal Manifest

Cho mỗi Public-slice, ghi tối thiểu:

- Stable capability ID, operation/endpoint/function/permission/config ID, source refs, trạng thái code đang hoạt động hay chỉ còn xác.
- Owner hiện được chỉ định và owner lịch sử, contract/scope quyết định, danh sách real callers/consumers, evidence/hashes.
- `classification` (`KEEP/TRANSFER/REMOVE/TRANSITION/UNKNOWN`) và **lý do**; không suy từ tên file.
- `forbidden_nodes/edges` và `allowed_edges` của Source DAG đích; runtime registration/permission/access bị cấm.
- Consumer migration: cũ gọi ai, mới gọi ai, dữ liệu/schema/migration steps, từng test sau chuyển.
- Với `TRANSITION`: người chịu trách nhiệm, phạm vi adapter, điều kiện kết thúc, mốc tháo bỏ, test tháo bỏ. Không dùng adapter chứa business orchestration hoặc quản lý state ở owner cũ.
- `negative_test_ids`, script/command xác minh absence, scan logs/exit status, code diff/hash và status.

Ví dụ tư duy: nếu **Root/Owner A** quản lý Model, **Chat/Owner B** không cần quản lý Model để xử lý chat, thì quản lý Model trong B là `TRANSFER/REMOVE`. Việc B có `reserve/register/unregister` cũ hoặc root→chat reverse RPC không tạo quyền giữ logic đó. Mọi consumer còn dùng B phải được chuyển sang API của A; rồi xóa route, dispatcher, grant, handlers và fallback của B.

## 3. Baseline oracle phân đôi: chứng minh hành vi đúng và sự vắng mặt

**Không chạy một suite gộp tất cả behavior cũ rồi yêu cầu replacement phải xanh 100%.**

1. **`KEEP` tests:** chạy baseline A trước; khóa golden/contract/event/trace tests thực sự còn hợp lệ; B cùng ngôn ngữ và C đích phải match trong phạm vi này.
2. **Legacy diagnostic:** phép chạy A về `TRANSFER/REMOVE` lưu như lịch sử để tìm callers, dữ liệu, failure paths và rủi ro chuyển đổi. **Không** coi output của nó là requirement của B/C.
3. **Negative architecture tests:** B/C phải thiếu những symbol/export/route, IPC/HTTP RPC, registered tool, model state/permission, dependency/sidecar, fallback/callback trái owner. Test runtime phải chứng minh request/call sai ownership không có đường kích hoạt hợp lệ; không chỉ dựa trên grep.
4. **Consumer migration tests:** consumer đã chuyển gọi đúng owner mới, thỏa hợp đồng còn hiệu lực, không lệ thuộc vào B. B vẫn chạy chat/workflow thực mà không khởi động logic Model manager cũ.
5. **Security/persistence:** quyền không còn cần phải được thu hồi; dữ liệu persistent phải được chuyển/bảo toàn hoặc có kế hoạch chính thức, không tự xóa dữ liệu thật.

**A gốc có thể không thể PASS negative checks vì nó còn legacy; đó là kết quả mong đợi theo migration scope, không phải parity fail.** Phải tách báo cáo `KEEP parity` khỏi `legacy absent B/C`, ghi đầy đủ khác biệt được phê duyệt; không xóa test `KEEP` để giấu regression.

## 4. Checklist kiểm chứng dọn sạch

- [ ] **Ownership:** chỉ một owner có thẩm quyền cho mỗi lifecycle/business operation; không có owner ngầm thứ hai.
- [ ] **Source/build:** không còn files/imports/exports/registrations/dispatcher/callback và bootstrap startup của legacy sai ownership trong target slice.
- [ ] **Protocol:** không còn endpoint/RPC/IPC/Named Pipe/tool registration/signal tương đương, không còn reverse call vi phạm DAG.
- [ ] **Config/permission:** flags, credentials, grants, auth policy/capability, service-discovery, env vars chỉ dùng legacy đã được bỏ hoặc thu hồi.
- [ ] **Runtime:** các đường legacy không thể kích hoạt qua fallback, stale registry, cold-start, restart, exception/error recovery, optional features.
- [ ] **Tests:** bỏ/đổi tests chỉ bảo vệ legacy nhưng giữ và bổ sung tests ranh giới ownership, negative route, valid caller workflows và regression.
- [ ] **Consumers:** real callers đã được chuyển sang owner hợp lệ, không còn đường ép họ qua B; không sửa âm thầm contract hợp lệ.
- [ ] **Persistence:** schema/data/receipts lịch sử có kế hoạch chuyển rõ; giữ historical evidence/rollback mà không dựng lại code chạy cũ.
- [ ] **Artifact proof:** script scans, relevant diffs, build/export inspection, negative runtime execution, integration traces và fresh verifier result đều lưu.

**Có source dead nhưng vẫn để tồn tại là không sạch về kiến trúc**: một agent tương lai có thể thấy API và tái sử dụng, một build khác có thể expose nó. Xóa implementation và wiring không còn hợp lệ sau khi kiểm tra consumer/ownership; không chỉ tắt bằng config hoặc comment. **Không xóa bằng chứng lịch sử dùng để audit**.

## 5. Áp dụng bắt buộc cho từng gate

| Gate | Trách nhiệm legacy/ownership | Tiêu chuẩn |
| --- | --- | --- |
| **G0** | Lập owner matrix, KEEP/TRANSFER/REMOVE/TRANSITION/UNKNOWN và consumer inventory | Không tự nâng legacy thành contract |
| **G1** | Map legacy để loại bỏ, chỉ viết lifecycle reproduction của KEEP | Không phát biên bản tái tạo logic owner khác |
| **G2** | Khóa KEEP baseline và legacy diagnostic riêng; chuẩn bị negative tests | A legacy behavior không là oracle parity |
| **G3** | Agent mới tái tạo KEEP, không sao chép legacy; verifier mới chạy parity + absence + substitution | Cả positive và negative phải PASS |
| **G4** | Port chỉ KEEP; xóa mọi code/config/route/permission legacy trong đích | C sạch theo ownership |
| **G5** | A/B/C so KEEP; B/C được kiểm bằng negative architecture + consumer migration | Không gọi khác biệt legacy là regression |
| **G6** | Nghiệm thu consumer moved, forbidden edges absent, transition retired, data safe | Chưa tháo legacy ⇒ BLOCKED, không COMPLETE |

Nếu xuất hiện consumer cũ khi đang dọn: cập nhật `ownership_manifest`, tạo migration step có bằng chứng; nếu phải sửa Knowledge Package vì phân loại sai, phát revision mới với **fresh reproducer**; **mỗi đợt test fresh verifier**. Những gate đã PASS cần đánh giá `STALE` theo reverse DAG impact và runtime composition.

## 6. Transition là khoản nợ hữu hạn, không phải permanent support

Không thể loại bỏ ngay vì consumer thực hoặc dữ liệu thực **không** đồng nghĩa chức năng phải được giữ lâu dài. Phải có:

1. Consumer, owner và lý do blocker xác thực.
2. Boundary adapter tối thiểu **chỉ khi thật sự cần và được chấp thuận**, không duplicate implementation quản lý state.
3. Mốc tháo bỏ/exit condition có thể kiểm chứng, test cho luồng chuyển đổi và xóa adapter.
4. Trạng thái gate `BLOCKED` nếu nhiệm vụ đã yêu cầu tách hoàn toàn mà transition chưa kết thúc; không đánh dấu `COMPLETE` chỉ vì code mới hoạt động.
5. Xác minh mọi consumer đã chuyển và các đường cũ không thể được gọi trước khi chốt cutover.

**Nguyên tắc chốt:** migration thành công khi **đường mới đúng theo hợp đồng hợp lệ** và **đường cũ không còn sai trách nhiệm**. Bảo toàn lịch sử để truy nguyên, không bảo tồn mã bẩn như một nghĩa vụ.
