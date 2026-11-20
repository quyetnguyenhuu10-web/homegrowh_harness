# Gateway V1 — acceptance matrix cho priority hai chiều và exact replay

> Test specification, không phải kết quả production đã chạy. Mỗi test phải có ID/sequence độc lập trên **App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App**; so sánh mọi ACK/cursor/receipt bằng dữ liệu ghi thực, không mock một bước rồi tuyên bố end-to-end PASS.

## A. Phân loại mức ưu tiên từ nghiệp vụ tin cậy

| P | Command chiều đi | Backend result/event chiều về | Điều kiện xác thực mức ưu tiên |
| --- | --- | --- | --- |
| P0 | `cancel` (UI Stop) | ACK/exception cùng request; `activity`/finalization **chỉ khi chứng minh liên quan Stop** | Correlation request ID + Session owner + `sendId`; không gán P0 cho mọi `completed` tự nhiên |
| P1 | `queue_draft`, `edit_draft`, `remove_draft`, `confirm_draft` | ACK/exception liên quan; `draft_queue`, `draft_confirmed` với owner/draft ID được xác thực | `conversationId` + `draftId` + Send ID + native inclusion proof cho confirmed |
| P2 | `pause` | ACK/exception, `activity.pauseState` pausing/paused có đúng Session correlation | `conversationId` + `sendId`, backend authority |
| P3 | `send` khởi tạo Session mới | ACK/exception và các event bắt đầu Session mới | Owner/admission đúng, không là Session intervention |

**Không tự phân loại:** `activity.running` không mặc nhiên là Start (có thể Resume); `activity.completed` không mặc nhiên là Stop (có thể kết thúc tự nhiên). Khi provenance/correlation không đủ, không tự nâng mức P0/P1/P2; phải xác định theo protocol hoặc dùng tuyến thông thường.

## B. Hai chiều đều phải ưu tiên

| Case ID | Input/setup | Kết quả phải quan sát |
| --- | --- | --- |
| PRI-001 | Cùng thời điểm có P3 Start, P2 Pause, P1 intervention, P0 Stop **đều đủ điều kiện** | **Chiều đi** scheduler chọn P0, P1, P2, P3; **chiều về** Backend outbox và Gateway relay cũng chọn P0, P1, P2, P3 nếu reply/event ở các lane độc lập |
| PRI-002 | 1.000 yêu cầu Start chờ admission; Stop hợp lệ đến cho Session đang chạy | Stop được dành capacity chuyển lên backend và kết quả Stop được relay ưu tiên trên Start backlog; không reset Session hoặc đổi owner |
| PRI-003 | Stop đã gửi nhưng backend chưa trả finalization | UI được hiện pending/accepted có chứng cứ, **không** báo `stopped` cho đến event backend authoritative |
| PRI-004 | Pause pending, intervention ready, Start backlog | Intervention đi/được relay trước Pause, Pause trước Start; state machine backend vẫn quyết định Pause hợp lệ |
| PRI-005 | Event P3 sequence 101 đã commit, P0 event sequence 102 mới có cùng `stream_id/epoch` | P0 **không** được bỏ qua 101; nếu cần ưu tiên thực sự thì dùng priority lane/stream khác trước khi cấp số, giữ replay/gap verification |
| PRI-006 | P0 và P3 ở hai priority lane độc lập, P3 chưa dispatch | P0 được gửi trước; không đổi số P3 hay giả ACK; cursor của từng lane độc lập |
| PRI-007 | User A (Desktop + Mobile) cùng xem, Stop phát đúng Session | Cả hai UI nhận event Stop theo stream scope được cấp quyền, cursor riêng; ACK Desktop không xóa sự kiện Mobile chưa nhận |
| PRI-008 | Backend từ chối Stop vì đang pausing/paused | Gateway relay error P0 thật, UI giữ state cũ/hiển thị lỗi, không fake success |
| PRI-009 | Sửa draft hai lần từ user, cùng draftId nhưng 2 request ID | Cả hai qua Gateway/Backend theo thứ tự, backend xác nhận từng lần; event tới UI theo sequence, không optimistic |
| PRI-010 | Mất ACK Gateway → Backend sau khi backend đã nhận `confirm_draft` | Chỉ đối chiếu receipt/read-only, không tự gọi lại native queue hoặc chuyển thành `send` |

## C. Matrix edge case áp cho từng hop

Mỗi hop phải chạy: next sequence, lost n+1 → nhận n+2, duplicates ID/body, same ID different body, same sequence different body, out-of-order, ACK loss, TTL/retention exceeded, epoch mismatch, unauthorized scope, backend/Gateway crash và backend rejects control. Với **request side effect**, không auto replay execution; với **authoritative event**, replay nguyên envelope/body và chỉ ACK đã apply liên tiếp. **Không** cho queue tiếp tục khi receipt đang `processing/unresolved` mà chưa reconcile.

**Blocking V1:** không đạt PRI-005 thì không công bố return-path priority; không đạt PRI-003/PRI-008 thì không công bố Stop state reliable; không có replay trên Backend → Gateway thì không công bố exact end-to-end replay; chưa có service auth/user ACL thì không expose Gateway ra Internet.
