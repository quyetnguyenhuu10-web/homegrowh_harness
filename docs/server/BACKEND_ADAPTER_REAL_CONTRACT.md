# Chat Workspace Backend — hợp đồng API hiện hành cho Gateway

> Audit source V1 (2026-11-19). Đây là tài liệu đối chiếu, **chưa chứng minh HTTP Gateway hay sequence event replay production đã triển khai**. Dùng cùng [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md) và [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md).

## 1. HTTP và sự kiện hiện có

- `package/chat-workspace/src/server.shared_leaf.ts`: `POST /api` nhận `{"request":DesktopRequest}` và trả `{"value": ..., "error": null}` hoặc `{"value": null, "error": HHError}`. **HTTP 200 không đồng nghĩa lệnh thành công:** phải kiểm `error`.
- `GET /events` hiện trả SSE `data: JSON`, `emit` broadcast tới các socket; **chưa có `backend_event_sequence`, per-user SSE replay log hoặc SSE event ID**.
- `package/desktop_protocol/src/protocol.contract.ts` định nghĩa chính thức `DesktopRequest`, `HostEvent`. Gateway adapter phải dùng đúng shape này.

## 2. Phân biệt ACK với kết quả nghiệp vụ

| User intent | Request backend | Receipt và event cần phân biệt |
| --- | --- | --- |
| Start Session | `{method:"send", input: ChatInput}` | Send accepted chưa phải finalization; theo dõi `activity`, `send_persisted` |
| Tin chen | `{method:"queue_draft",input:{id,conversationId,text}}` | Đã queue chưa phải native-included; `draft_confirmed` chỉ sau inclusion proof |
| Sửa tin chen | `{method:"edit_draft",conversationId,draftId,text}` | Backend `interventionQueue.edit` áp dụng thành công rồi mới có `draft_queue` authoritative, UI không optimistic |
| Xóa | `{method:"remove_draft",conversationId,draftId}` | Chỉ cho draft còn queued; `draft_queue` phản ánh thay đổi |
| Xác nhận | `{method:"confirm_draft",conversationId,draftId}` | ACK enqueue không thay native Request inclusion proof |
| Pause | `{method:"pause",conversationId,sendId}` | ACK chưa phải paused; chờ `activity.pauseState="pausing"` rồi `"paused"` |
| Resume | `{method:"resume",conversationId,sendId}` | ACK chưa phải running; chờ activity xác nhận |
| Stop | `{method:"cancel",conversationId}` | `{accepted:true,sendId}` chỉ xác nhận ý định Stop; chờ activity và finalization có thẩm quyền |

Backend hiện từ chối Stop khi pause state đang `pausing/paused/resuming`. Gateway phải relay lỗi, **không tự Resume để ép Stop** và không báo stopped từ một receipt accepted.

## 3. Yêu cầu tích hợp bốn hop

1. App → Gateway: tất cả Send, intervention, sửa, Pause, Stop là request có ID/sequence riêng, xác thực/ACL tại Gateway.
2. Gateway → Backend: định tuyến đúng backend Session owner, gọi API `DesktopRequest` bình thường; request timeout **không được tự thực thi lại**.
3. Backend → Gateway: Backend phải cấp sequence và lưu event trước khi emit. Hiện chưa có; Gateway đánh số sau khi nhận sẽ không phát hiện event mất trước Gateway.
4. Gateway → App: relay event/receipt đã xác nhận, theo priority **Stop P0 > Intervention P1 > Pause P2 > Start P3** cho cả chiều đi lẫn chiều về, giữ sequence và causal order. Client chỉ áp dụng theo cursor liên tiếp.

Không để client tự gắn `priority=P0` rồi bỏ xác thực; phân loại từ method, owner, correlation và backend event type đáng tin cậy. Priority lane riêng nếu cần overtaking, **không đổi sequence đã commit trong cùng stream**. Gateway adapter stub test không phải test backend production.

## 4. Các bài test còn bắt buộc khi nối backend thật

- `queue_draft` → `edit_draft` backend applied → `draft_queue` → Gateway event sequence → UI update; sửa bị reject thì UI giữ nguyên.
- Pause: `pausing` → `paused`; Stop: ACK accepted ≠ finalized, không giả kết thúc; event trả về ưu tiên đường về P0/P1/P2/P3.
- Mất ACK, trùng, gap, body mismatch, retention/snapshot, hai thiết bị cursor khác nhau, owner sticky theo **Session**. Không được kết luận exactly-once nghiệp vụ chỉ từ SQLite journal nếu chưa có chứng cứ backend.
