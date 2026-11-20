# Load Balancing & Multi-Backend Chat Workspace

> **Thiết kế dự kiến, chưa triển khai.** Gateway là cổng công khai duy nhất. **V1 mỗi backend có giới hạn số user đồng thời bằng cấu hình, không gán user cố định; Session đã nhận phải ở nguyên backend đến khi hoàn tất.** Xem [USER_CONVERSATION_STORAGE.md](USER_CONVERSATION_STORAGE.md).

## 1. Nguyên tắc bắt buộc

1. **Giới hạn số user theo cấu hình ngay từ V1.** Mỗi backend có `max_users`: số `user_id` **đang có công việc/lease hoạt động đồng thời** tối đa, không phải tổng số tài khoản đã từng đăng nhập hoặc lưu trên máy. Có thể mở rộng sau này bằng cách chỉnh cấu hình.
2. **Cân tải khi nhận request tạo Session.** User không bị gán cố định vào một backend. Gateway có thể chọn backend khác cho request/Session mới, miễn không xung đột với Session và quyền ghi dữ liệu đang hoạt động.
3. **Session Affinity bắt buộc.** Khi backend đã nhận một request tạo Session, toàn bộ Session đó, gồm Send tiếp nối, event, streaming, tool call/result, Stop/Pause/Resume, approval, persistence và finalization, chỉ được chạy tại backend đã nhận cho đến khi hoàn tất. Không chuyển một phần Session sang backend khác.
4. **Một nguồn sự thật.** Gateway không tạo timeline/Session. Mỗi hội thoại đang có Session chỉ có một owner/writer hợp lệ. DB vẫn phân vùng theo user, nhưng user không bị ghim backend vĩnh viễn; trước khi Session mới sang backend khác phải bảo đảm Session cũ đã hoàn tất, dữ liệu bền vững và lease/lock được giải phóng an toàn.
5. **Private-only backends.** Cùng máy thì loopback/named pipe có kiểm soát; khác máy thì private network và service-to-service authentication/TLS. Không cho client truy cập trực tiếp Backend.
6. **Fail closed / fail-fast V1.** Không tự gửi lại lệnh tạo Send sang backend khác khi chưa xác định kết quả lệnh cũ; backend/Gateway chết thì lỗi rõ ràng, không tự restart/failover.
7. **Gateway Queue riêng, không thay hàng đợi Chat Workspace.** Gateway xếp hàng hai nhóm đầu vào: request **khởi đầu Session** và request **nhắn chen khi Session đang chạy**, gồm cả thao tác **sửa, xóa, xác nhận draft từ user**. **Mỗi lần sửa là một request Gateway riêng**; sau khi qua Gateway vẫn gọi đúng `edit_draft` trên backend đang sở hữu Session, không tự tạo Send mới. **Backend chấp nhận sửa thành công trước → Gateway nhận và định tuyến kết quả/sự kiện tới user → UI mới cập nhật**, không sửa optimistic. Chi tiết: [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md).
8. **Sequence + body API request + replay V1 trên CẢ 4 CHIỀU:** App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App đều có sequence/body/ACK/cursor riêng, cùng thuật toán phát hiện gap/mismatch và ma trận edge case bắt buộc. Backend phải cấp sequence event **trước khi gửi tới Gateway** để Gateway nhận biết event bị thiếu ở hop nội bộ. Sequence điều phối không thay backend queue, Session affinity hay nguyên tắc fail-fast; không tự thực thi lại lệnh có side effect. Chi tiết: [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md).
9. **Ưu tiên CẢ ĐƯỜNG ĐI VÀ ĐƯỜNG VỀ của user có Session đang chạy:** **P0 Stop > P1 nhắn chen > P2 Pause > P3 bắt đầu Session mới**, áp dụng cho request App → Gateway → Backend **và receipt/event Backend → Gateway → App**. Stop có mức cao nhất; Pause sau nhắn chen, không được vượt do control lane riêng. Mọi control vẫn đến đúng Session owner; trạng thái chỉ do backend xác nhận, ACK accepted không phải Pause/Stop hoàn tất. Mỗi hop có sequence/ACK riêng; chỉ được vượt bản tin backlog khác lane, **không nhảy cóc trong cùng stream**. Xem [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md).

### 1.1. Giới hạn user của một backend

Mỗi backend có TOML cấu hình riêng, ví dụ [`backend.example.toml`](backend.example.toml):

```toml
[capacity]
max_users = 4
```

- `max_users` phải là số nguyên dương. Giá trị `4` nghĩa là một backend nhận tối đa **4 user khác nhau đang chiếm slot đồng thời**. Nhiều Session của cùng một user trên chính backend đó vẫn chiếm một slot user; `max_sessions` nếu có là hạn mức khác.
- Gateway đặt reservation nguyên tử; backend xác minh lại ở bước admission. Backend hết slot không nhận user mới, Gateway có thể chọn backend rảnh khác **chỉ khi request chưa được backend nào nhận**. Nếu cả pool tạm hết slot nhưng Gateway Queue còn capacity, yêu cầu khởi đầu Session có thể **chờ tại Gateway**; nếu Gateway Queue đầy/hết hạn hoặc không còn đường phục vụ hợp lệ, trả lỗi quá tải rõ ràng. **Không** đẩy request thẳng vào hàng đợi backend để né giới hạn.
- Slot của user chỉ được giải phóng sau khi **mọi Session và tác vụ ghi/event liên quan của user trên backend** đã hoàn tất và lưu bền vững. Không coi mất ACK hay disconnect là đã giải phóng slot.
- Muốn tăng capacity chỉ cần nâng `max_users` ở cấu hình backend nếu máy đủ tài nguyên và không bị giới hạn khác. Giảm hạn mức dưới mức đang dùng không hủy Session; chỉ từ chối nhận thêm. V1 áp dụng thay đổi bằng khởi động có chủ đích, không tự reload/restart.

## 2. Kiến trúc

```text
               Desktop / Web PC / Mobile
                         |
                   HTTPS / JSON / SSE
                         |
                  +------v-------+
                  | API Gateway  |
                  | Auth + ACL   |
                  | Gateway Queue|
                  | Sync / SSE   |
                  +------+-------+
                         |
             +-----------v------------+
             | Backend Registry       |
             | Health / Load Monitor  |
             | Session/Conversation   |
             | Active Owner Registry  |
             | Least-Load Scheduler   |
             +-----------+------------+
                         |
             +-----------+------------+
             |           |            |
             v           v            v
          Backend A   Backend B    Backend C
          80% load    30% load     55% load
             |           |            |
             +-----------+------------+
                   User-isolated DBs
                   and Session boundaries

  New Session: choose a backend with free user slots
  Session running on A: all commands/events stay at A
  Later Session after finalization: may choose B
```

## 3. Backend Registry và giám sát tải

Mỗi backend có `backend_id` ổn định, endpoint nội bộ, capability/permission, trạng thái `healthy | degraded | draining | unavailable`, phiên bản protocol, `max_users`, số user đang giữ slot, giới hạn Session/concurrency và heartbeat/metric có timestamp. Gateway không dùng metric quá hạn hoặc node chưa sẵn sàng để gán công việc mới.

Số liệu đầu vào cho scheduler (tùy mức hỗ trợ thực tế):

| Tín hiệu | Ý nghĩa |
| --- | --- |
| `active_sessions / max_sessions` | Tỷ lệ sử dụng slot Session hiện tại |
| `active_user_leases / max_users` | Tỷ lệ slot user khác nhau đang được giữ trên backend |
| `queued_requests` | Công việc đang chờ admission |
| `cpu_utilization`, `memory_headroom` | Mức tài nguyên còn lại |
| `recent_request_latency` | Dấu hiệu backend đáp ứng chậm |
| `available_models`, `repository_access` | Backend có khả năng xử lý yêu cầu hay không |
| `healthy`, `draining`, `metric_age` | Backend có được nhận công việc mới hay không |

**Định nghĩa backend "rảnh hơn":** Trong tập backend **đủ điều kiện**, ưu tiên node có tải chuẩn hóa thấp và headroom tốt, ví dụ Weighted Least-Load/Least-Connections có trọng số capacity. Không kết luận chỉ từ số request thô: một AI Session có thể chiếm nhiều tài nguyên hơn nhiều request đọc lịch sử.

Scheduler thực hiện **atomic reservation/admission** theo cả số slot user và slot Session để hai request đồng thời không cùng đọc chỉ số cũ rồi chọn quá giới hạn. **Cả request đang phục vụ Session và phản hồi/sự kiện của Session đang hoạt động đều được ưu tiên trước Start mới và phản hồi Start backlog**; trong nhóm đó chọn **Stop > Intervention > Pause**. Đường đi ưu tiên handoff, đường về ưu tiên chuyển event/receipt có thẩm quyền qua hai hop Backend → Gateway và Gateway → User. Không phá sequence/phụ thuộc nhân quả, không preempt lệnh backend đã nhận hay tự tạo event. **Chỉ Gateway Queue** giữ request chưa handoff; hàng đợi backend/native vẫn làm nhiệm vụ riêng và không được hợp nhất. Hỗ trợ ngưỡng quá tải, giới hạn queue, backpressure và trả lỗi `overloaded/retry_after` thay vì đẩy vô hạn. Xem [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md).

## 4. Session/Conversation Owner Registry và quy tắc routing

Hợp đồng metadata tối thiểu (không phải schema đã được triển khai):

```json
{
  "user_id": "usr_local_01",
  "conversation_id": "conv_01",
  "send_id": "send_01",
  "backend_id": "backend_b",
  "owner_generation": 7,
  "routing_state": "running"
}
```

- Registry lưu **`(user_id, conversation_id, send_id/session_id) -> backend_id`**, `owner_generation`/fencing và trạng thái vòng đời Session. `user_id` là khóa danh tính/namespace DB, **không phải khóa gán backend cố định**. Một hội thoại đang chạy chỉ được có một Session owner/writer hợp lệ.
- **Request tạo Session mới:** Gateway xác thực user và quyền hội thoại, kiểm tra có Session/lease đang hoạt động hay không, rồi lựa chọn backend healthy có slot `max_users` và tài nguyên phù hợp. Admission và reservation phải nguyên tử; nếu đã được nhận thì ghim Session vào backend đó.
- **Nhắn chen trong Session đang chạy:** yêu cầu có thể chờ trong Gateway Queue, nhưng khi được cho qua **phải chuyển tới đúng backend đang chạy Session và đi qua `queue_draft`**; việc xác nhận nhắn chen đi theo `confirm_draft` và native inclusion proof như backend hiện tại. Không tự tạo `send` mới hoặc gọi Native Session trực tiếp chỉ vì hàng đợi Gateway đã nhả yêu cầu.
- **Session đang chạy:** mọi yêu cầu điều khiển, tool, event, SSE và resync thuộc Session đều định tuyến đúng backend đã nhận, kể cả khi backend khác rảnh hơn.
- **Sau khi kết thúc:** chỉ sau khi hoàn tất và lưu bền vững, giải phóng toàn bộ Session/DB lease và không còn owner xung đột thì request/Session **mới** có thể chọn backend khác. Các yêu cầu chỉ đọc lịch sử vẫn cần routing/authorization tới snapshot có thẩm quyền và không đọc DB khi writer khác chưa bàn giao an toàn.
- **SSE:** Gateway nhận sự kiện từ backend đang giữ Session, lọc theo user/conversation được phép; khi mất mạng client rồi resync trong lúc Session còn chạy phải tới đúng backend cũ.
- **Idempotency:** Dùng `request_id` để chống gửi trùng, có khóa/record kết quả ở owner hoặc kho điều phối nhất quán; Gateway không được coi retry HTTP là một Send mới.
- Owner Registry là metadata định tuyến, **không phải database lịch sử thay thế**.

## 5. Tình huống lỗi và thay đổi tải

| Tình huống | Hành vi |
| --- | --- |
| Backend A khỏe nhưng tải cao hoặc đạt `max_users` | Session đã nhận tiếp tục ở A; request tạo Session **mới, chưa admission** có thể được chọn backend B nếu không có owner/lock dữ liệu xung đột |
| Backend A `draining` để bảo trì | Ngừng admission mới; các Session đã nhận tiếp tục đến khi hoàn tất; V1 không tự chuyển Session đang chạy |
| Backend A chết giữa AI Session | **V1 fail-fast**: đánh dấu unavailable, request thuộc Session đó nhận lỗi rõ ràng (ví dụ HTTP 503/HHError), stream báo mất kết nối; **không tự restart, chuyển Session, replay hoặc retry Send**; giữ record owner chưa hoàn tất để đối chiếu thủ công |
| Gateway chết | **V1 fail-fast**: tất cả client báo lỗi Gateway không khả dụng, không tự restart Gateway, không kết nối trực tiếp Backend và không tự khôi phục |
| Gateway được khởi động lại thủ công | Sau khi sẵn sàng mới kiểm tra owner registry và cho phép `bootstrap/resync`; không tự gán lại owner tùy tiện |
| SSE disconnect khi dịch vụ vẫn sống | Có thể resync dữ liệu sau kết nối lại; không dùng reconnect để che giấu lỗi tiến trình chết; không tự khởi động Send |
| Backend được khởi động lại thủ công | Chỉ nhận request sau khi kiểm tra ready, owner generation và DB an toàn; không tự failover |

**Bản đầu cố ý fail-fast, không tự khôi phục:** Backend hoặc Gateway chết phải sinh lỗi có thể quan sát (nguồn lỗi, mã lỗi, yêu cầu bị ảnh hưởng, hướng xử lý), không treo vô hạn hoặc trả ACK giả. Khi mất xác nhận một Send, trạng thái là **chưa xác định** cho tới lúc khởi động lại dịch vụ và kiểm tra DB; không tự phát lại yêu cầu. **Chọn lại backend cho Session mới sau khi Session cũ kết thúc an toàn là cân tải thông thường; chuyển một Session đang chạy sang backend khác là failover và bị cấm trong V1.** Không được xóa owner record chỉ vì tiến trình chết.

## 6. Ranh giới database, filesystem và đa người dùng

- **Mỗi `user_id` có kho DB hội thoại riêng** (namespace không giao nhau), **không có backend cố định cho user**. Phải bảo đảm quyền sở hữu ghi/lease nhất quán khi Session đang chạy và chuyển giao an toàn trước khi Session sau chọn node khác. Nếu nhiều Session của một user ở các hội thoại khác nhau có thể chạy khác backend, mọi truy cập DB/catalog user cần cơ chế đồng bộ/khóa an toàn; nếu chưa có, Gateway tuần tự hóa/ghim tạm các công việc xung đột, không được phá an toàn SQLite.
- Cấu trúc hiện tại dùng `conversation_db_directory` và `conversation.db` theo từng hội thoại. Mô hình đích cấu hình `storage.users_root` trong `configs/users.toml`; đường dẫn DB lưu tương đối `user_id/db/<repo>/<conversation-id>/conversation.db` và backend dựng `databaseRoot` từ root tin cậy + user ID, không nhận đường dẫn tuyệt đối do client gửi. Nếu yêu cầu **đúng một file SQLite/user** thì cần migration/lớp storage mới, không thể chỉ đổi router. Chi tiết trong [USER_CONVERSATION_STORAGE.md](USER_CONVERSATION_STORAGE.md).
- Nếu chạy **nhiều máy**, backend được chọn phải truy cập được repository, sandbox, công cụ/native executable, secret và model provider cần thiết; không chọn node chỉ dựa trên CPU rảnh.
- Gateway Auth Store có thể giữ `user_id`, `device_id`, token phiên và quyền; backend không quản lý Refresh Token. `user_id` đã xác thực gắn vào mọi request nhưng **không thay thế** resource authorization.
- Mỗi user có thể có nhiều client nhưng chỉ nhìn thấy kho hội thoại của user đó. Cần cô lập quyền truy cập hội thoại, repository, filesystem và dữ liệu tại backend/storage boundary, không chỉ tại Gateway.

## 7. Tích hợp ít thay đổi vào Chat Workspace

1. Xây **Backend Registry + Scheduler + Session Owner Routing** ở Gateway, không tại UI hoặc Session Engine; mỗi instance nhận `max_users` từ cấu hình.
2. Giữ hợp đồng nội bộ HTTP POST `/api` và SSE `/events` hiện hành khi có thể; Gateway chọn backend cho Session mới, giữ route của Session đã nhận đến khi hoàn tất, xác thực conversation thuộc user rồi SSE fan-out.
3. Chuyển database root qua cấu hình user-scoped khi tạo backend owner; Backend chỉ cần bổ sung các **đầu nối tối thiểu** nếu thiếu: health/readiness, load/capability reporting, admission/owner recovery và authorization/fencing phù hợp; không viết lại render paging hoặc native session loop.
4. Kiểm thử: backend `max_users=2` từ chối user thứ ba khi đủ slot; yêu cầu đầu Session chờ Gateway Queue khi đủ sức chứa; **cùng lúc có Stop/nhắn chen/Pause/Start hợp lệ thì thứ tự dispatch là Stop → nhắn chen → Pause → Start**, FIFO khi cùng ưu tiên, không bỏ gap sequence/không đảo lệnh phụ thuộc; đổi cấu hình lên 3 sau restart thủ công thì nhận được user thứ ba; Session đã nhận không chuyển backend; nhắn chen Gateway handoff → `queue_draft` → `confirm_draft` → native inclusion proof (không bỏ qua hàng đợi backend), EOF→next Send giữ nguyên; nhiều client, request trùng, hủy Send, DB lock/lease, **backend/Gateway crash ⇒ fail-fast, lỗi rõ ràng, không tự restart/failover/replay**.

**Kết luận:** **Configurable Max Concurrent Users per Backend + Least-Load Admission + Session Affinity + Private Backend Pool**. Backend không được gán user cố định; chỉ ràng buộc Session đã nhận đến lúc finalization. Mở rộng slot user bằng TOML, không giả định Session chạy dở có thể chuyển node; không quảng bá mô hình đa user/đa backend là đã triển khai cho đến khi kiểm chứng ownership và persistence.
