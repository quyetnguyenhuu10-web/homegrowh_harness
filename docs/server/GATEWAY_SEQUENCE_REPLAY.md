# Sequence + JSON API body: phát hiện mismatch, nhận đúng thứ tự và relay lại chính xác

> **QUYẾT ĐỊNH BẮT BUỘC V1; THỰC THI TỪNG LÁT CẮT.** Đã có lib sequence và SQLite journal bốn chiều; **Backend → Gateway** có nguồn event durable `/events-after` với hash/epoch/sequence; **Gateway → App** có SQLite outbox riêng từng client, API private `GET /v1/events` + `POST /v1/events/ack` và SSE `GET /v1/events/stream` dùng cùng event sequence. App → Gateway và Gateway → Backend hiện thực thi `queue_draft/edit_draft/remove_draft/confirm_draft` (P1), `pause` (P2), `cancel` (P0) và **Send văn bản** (P3) ở V0; `confirm_draft` đòi hỏi Backend-applied queue receipt và durable confirmation claim, chỉ sự kiện Native Request inclusion có tương quan mới chứng minh đã thêm vào Session. Chưa có full Composer/History/Paging hay UI client cutover, chưa có V1 production. **Cùng cơ chế sequence + JSON body/digest + phát hiện mismatch + ACK/cursor + replay vẫn bắt buộc cả bốn chiều:** **User App → Gateway, Gateway → Backend, Backend → Gateway → User App**; không có miễn trừ do nội bộ.
>
> Cơ chế này phục vụ [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md), [SERVER_ARCHITECTURE_MODELS.md](SERVER_ARCHITECTURE_MODELS.md) và [LOAD_BALANCING.md](LOAD_BALANCING.md). **Không** coi sequence do Native Session, SQLite row hay event thô hiện có là sequence truyền tải Gateway: các miền sequence là độc lập.

> **Bổ sung chống Send trùng ở lát cắt 7:** `lib/send-id-ledger` lưu
> ràng buộc `[backendId,sendId]` với toàn bộ owner/outer requestId và
> SHA256 body **trước** Gateway priority admission. Khi khởi động, server
> backfill từ legacy P3 `app_to_gateway` outbox; claim orphan không có
> outbox vẫn bị chặn. Backend `/events-after` chỉ cung cấp **positive**
> proof `activity`/`send_persisted`, không có event không chứng minh tác vụ
> chưa chạy. Bảo vệ này **chỉ áp dụng Send qua Gateway** và không thay
> thế tính atomic Native Session DB ↔ event journal.

## 1. Bốn chiều, bốn miền sequence độc lập

| Chiều truyền | Bên cấp sequence và lưu body/receipt | Bên kiểm tra sequence, trả ACK/cursor | Nội dung và xử lý khi thiếu |
| --- | --- | --- | --- |
| **User App → Gateway** | User App: `client_sequence` + request JSON body + request ID | Gateway xác minh và trả `last_applied_sequence`/`expected_sequence` | Lệnh đầu Session, nhắn chen, sửa/xóa/xác nhận draft; thiếu lệnh thì **chặn handoff** và yêu cầu đối chiếu theo ID |
| **Gateway → Backend** | Gateway: `backend_request_sequence` + body chuyển tiếp bất biến + ID tương quan | Backend xác minh, trả cursor/receipt tiếp nhận có thẩm quyền | Handoff `send`, `queue_draft`, `edit_draft` và điều khiển khác; thiếu/sai thứ tự thì **không thực thi vượt** |
| **Backend → Gateway** | Backend: `backend_event_sequence` + event/body được lưu trước khi phát | Gateway kiểm liên tục, trả cursor, yêu cầu event thiếu từ Backend | Event Native/Session, result/receipt, `draft_queue`; Gateway **chưa được phát downstream vượt qua khoảng trống** |
| **Gateway → User App** | Gateway: `event_sequence` + body/event được lưu trước khi fan-out | App tự kiểm liên tục, trả cursor trong API body/ACK, lấy lại event thiếu | Event đã được backend xác nhận, SSE/relay tới từng UI; **UI không cập nhật vượt sequence thiếu** |

**Bất biến bắt buộc:** Bốn chiều dùng **cùng thuật toán phát hiện mất, lặp, sai thứ tự, sai body, sai epoch và phục hồi gap**, nhưng **không dùng chung một bộ đếm**. Gateway đóng vai trò **receiver** ở chiều App → Gateway và Backend → Gateway, đồng thời là **sender** ở chiều Gateway → Backend và Gateway → App. Backend và App cũng phải tự giữ cursor của các chiều mình nhận.

- Mỗi bên gửi lưu **bản ghi đã cấp sequence cùng body bất biến**; mỗi bên nhận giữ `last_applied_sequence` liên tục đã được xử lý có thẩm quyền. Bên nhận gửi cursor/ACK **ngược chiều** bằng JSON API body hoặc control/ACK envelope riêng, không dựa vào việc TCP/SSE đã ghi thành công.
- Trong mỗi chiều, truyền các trường tương đương `direction`, `stream_id`/`lane_id`, `stream_epoch`, `sequence`, `message_id/request_id`, `body_hash` và `body`; ACK/replay mang scope, epoch và `last_applied_sequence`/`after_sequence`. Tên trường có thể chuyên biệt theo chiều nhưng semantics phải đồng nhất.
- **Request là lệnh có side effect** (App → Gateway, Gateway → Backend); **event là dữ liệu đã xảy ra** (Backend → Gateway, Gateway → App). Có thể phát lại **envelope/receipt bất biến để đối chiếu** ở cả bốn chiều, nhưng **không tự phát lại thực thi lệnh** khi mất ACK hoặc backend chết. Bên nhận phải tra record idempotency/receipt và trả kết quả cũ nếu lệnh đã được áp dụng.

- Dùng số nguyên tăng liên tục `1, 2, 3…` trong **từng scope**, không so sánh số giữa hai user/hội thoại/view khác nhau. Sequence phải được biểu diễn chính xác trên JSON (ưu tiên chuỗi số thập phân nếu vượt miền số nguyên an toàn của JavaScript).
- Mỗi stream có `stream_id` và `stream_epoch` (generation) để phân biệt reset/handoff được kiểm soát. **Không tái sử dụng cùng bộ (stream_id, epoch, sequence) cho body khác**. Nếu đổi epoch, app phải thực hiện handshake/snapshot có thẩm quyền trước khi áp dụng tiếp, không coi sequence reset là số mới nối tiếp.
- Không dựa vào riêng sequence để xác thực: Gateway vẫn phải kiểm tra Access Token, `user_id`, device session, quyền đối với conversation/view và nội dung từng request.
- `client_sequence`, `backend_request_sequence`, `backend_event_sequence` và `event_sequence` **không phải một số duy nhất**: một request sửa có thể sinh nhiều event, còn một event có thể đến từ backend mà không do request của client đó khởi tạo.

### 1.1. Handoff không làm mất danh tính nhưng phải có sequence mới theo chiều

Ví dụ `App → Gateway` request số 82 được Gateway chấp nhận: khi đến lượt, Gateway gửi `Gateway → Backend` số 47, **giữ nguyên `request_id`/`input_id` và correlation** của request gốc; Backend nhận 47, kiểm body, ghi receipt và mới chạy API bình thường. Backend tạo event `Backend → Gateway` số 101; Gateway kiểm đủ từ 1…101 rồi mới đưa event đã xác nhận vào stream `Gateway → App` số 63. App nhận 63 và ACK lại. **Không suy ra 82 = 47 = 101 = 63**, cũng không dùng một ACK tầng dưới để giả mạo ACK tầng trên.

Mỗi hop có một log/receipt theo scope độc lập; Gateway phải lưu mapping `original_request_id → backend_id, backend_request_sequence, backend_receipt → backend_event_id/sequence → gateway_event_sequence`. Khi một hop thiếu dữ liệu, phục hồi **đúng hop**, không tự tạo Session, không gửi lại tin nhắn nhắn chen thẳng tới model và không bỏ qua backend queue.

## 2. JSON API body là hợp đồng giữ thứ tự request

Minh họa **schema mục tiêu**, không phải API/enum production đã hỗ trợ:

```json
{
  "request_id": "edit-82",
  "device_session_id": "device-a",
  "conversation_id": "conv-1",
  "client_sequence": "82",
  "body_hash": "sha256:<canonical-body-digest>",
  "request": {
    "method": "edit_draft",
    "draftId": "draft-1",
    "text": "Nội dung đã sửa"
  },
  "sync": {
    "stream_id": "conv-1",
    "stream_epoch": "epoch-7",
    "last_applied_sequence": "100"
  }
}
```

- **Mỗi thao tác user là một request riêng**, gồm tạo Session, nhắn chen, sửa/xóa/xác nhận draft. Mỗi request có `request_id` duy nhất, `client_sequence` tăng đều theo lane. Chỉ nội dung `request` trong body được backend xử lý; metadata sequence/ACK do Gateway quản lý.
- Gateway so sánh `client_sequence` với **sequence kế tiếp đang chờ** trong lane. Nếu nhận 82 khi chưa có 81, không cho 82 thực thi trước; trả `request_sequence_gap`/`expected_client_sequence=81` hoặc giữ 82 pending theo chính sách được chốt, nhưng không đảo thứ tự.
- Gateway lưu ánh xạ `(device_session_id, lane, client_sequence, request_id) -> canonical_request_body_hash + receipt/status`. **Lặp lại cùng ID/sequence và body đồng nhất** không thực thi hai lần, chỉ tra cứu receipt. **Cùng ID/sequence nhưng body khác** trả `request_body_mismatch`, không chuyển xuống backend.
- `body_hash` được tính từ **canonical JSON body nghiệp vụ** theo quy tắc canonicalization thống nhất (không tính chính `body_hash`, `sync` hoặc metadata vận chuyển thay đổi theo lần gọi). Gateway phải **tự tính lại** hash từ body nhận được, không tin hash do client khai. Hash dùng để nhận biết mismatch, **không thay thế xác thực hay chữ ký**.
- Nếu API request cũ chưa rõ backend đã thực thi hay chưa (mất ACK), app dùng **read-only request-status/reconcile** bằng ID gốc; không tự chạy lại `send`/`confirm_draft`/`edit_draft` để lấp gap khi thiếu chứng cứ. Sau khi đã xác minh trạng thái mới cấp/tiến `client_sequence` tiếp.
- Gateway chỉ phản hồi **đã nhận trong Gateway Queue** khi mới queue; không coi đó là Backend accepted. Đặc biệt **sửa draft chỉ thành công sau khi backend `edit_draft` chấp nhận và áp dụng**, sau đó Gateway mới phát event có sequence để UI cập nhật.

## 3. Event sequence, phát hiện mất và yêu cầu lấy sequence tiếp

Gateway cấp `event_sequence` **trong đúng stream scope sau khi nhận thay đổi có thẩm quyền từ backend**, ghi vào replay log theo thứ tự rồi mới relay tới những UI được phép. Với sửa draft, chỉ cấp sự kiện `draft_edited` thành công khi backend đã xác nhận thao tác.

**Event mẫu** (contract đề xuất):

```json
{
  "stream_id": "conv-1",
  "stream_epoch": "epoch-7",
  "event_sequence": "102",
  "request_id": "edit-82",
  "type": "draft_edited",
  "body": {
    "draftId": "draft-1",
    "text": "Nội dung đã sửa"
  }
}
```

App giữ `last_applied_sequence` của **dãy đã thực sự áp dụng liên tiếp**, không phải số cao nhất từng nhận:

1. Nhận đúng `last_applied_sequence + 1` ⇒ xác minh scope/epoch/schema, áp dụng body hợp lệ vào state UI, rồi cập nhật cursor; trả cursor mới cho Gateway trong API body/ACK hoặc lần gọi lấy tiếp.
2. Nhận `event_sequence <= last_applied_sequence` ⇒ bản lặp: bỏ qua hoặc đối chiếu body đã có, **không áp dụng hai lần**. Nếu cùng (stream, epoch, sequence) nhưng body khác ⇒ `event_body_mismatch`, dừng cập nhật stream và yêu cầu đối chiếu có thẩm quyền.
3. Nhận `event_sequence > last_applied_sequence + 1` ⇒ **phát hiện nhảy cóc/gap**; giữ các event đến sớm trong bộ đệm giới hạn, **không áp dụng nhảy vượt** qua sequence thiếu. Ví dụ đã áp dụng 100 mà nhận 102, cần lấy 101 trước.
4. App gửi JSON body **cursor đã áp dụng** tới Gateway để lấy sequence tiếp theo. Gateway tìm trong replay log và trả **nguyên event đã phát lần đầu** (cùng stream/epoch, sequence và body; không gắn số mới hoặc tính lại body), theo thứ tự 101, 102...; app xác minh rồi mới tăng cursor.

**API replay minh họa:**

```json
{
  "request": {
    "method": "events_after",
    "stream_id": "conv-1",
    "stream_epoch": "epoch-7",
    "after_sequence": "100",
    "limit": 64
  }
}
```

**Response minh họa:** `{"events":[{"event_sequence":"101","body":{}},{"event_sequence":"102","body":{}}],"next_sequence":"103","has_more":false}`. Mỗi event thực tế vẫn mang `stream_id`/`stream_epoch`/`type` và body gốc. `next_sequence` là sequence dự kiến **để tiếp tục đọc**, không có nghĩa UI đã áp dụng tới đó. Cần xác thực và giới hạn `limit`; không cung cấp replay của user/view khác chỉ vì client đoán được ID.

- Mỗi UI/device giữ **cursor riêng**, cùng stream có thể được nhiều client đọc với tiến độ khác nhau. Gateway không dùng ACK của một thiết bị để xóa các event mà thiết bị khác vẫn có quyền lấy lại trong cửa sổ retention.
- `events_after` là API **chỉ đọc để đồng bộ**; không tạo AI Session mới, không vào hàng đợi request đầu Session/nhắn chen và không dùng `client_sequence` của lệnh nghiệp vụ để chặn việc khôi phục gap. Nó vẫn phải được auth/ACL/rate-limit và kiểm tra cursor.
- Để relay **chính xác**, Gateway phải có **replay log/buffer giữ đầy đủ event và body, theo sequence**. **Chỉ có số sequence mà không lưu body không thể phát lại nội dung đã mất**. Retention và storage phải đủ cho phạm vi replay cam kết; nếu chưa có thì không được tuyên bố có exact replay.
- **Phạm vi bằng chứng đủ bốn chiều:** Backend V0 hiện đã cấp `backend_event_sequence`, lưu exact body/hash trước SSE và cho Gateway gọi `/events-after`; Server V0 đọc source log liên tiếp, xác minh SHA-256, lưu và phân phối per-client sau lọc quyền với sequence mới. Nếu thiếu 101, không được lấy 102 làm sự kiện tiếp theo. **Chưa xong:** Backend chưa xác thực đầy đủ `backend_request_sequence` phía gateway cho toàn bộ lệnh; UI SDK chưa đọc/ACK toàn bộ Gateway events; cross-DB Session/event chưa atomic, source event lọc view chưa có authenticated view registry. Khi log thiếu thì fail-closed/resync thay vì tạo event giả.
- Cursor phải tương ứng với state UI đã áp dụng thành công; nếu app muốn duy trì cursor qua crash, phải lưu state/cursor nhất quán, không ghi cursor mới trước khi state được bảo toàn.
- Sequence của sự kiện chỉ được cấp cho event thực sự thuộc stream/scope đó; nếu Gateway lọc event theo quyền/view thì phải có stream sequence nhất quán **sau lọc**, tránh báo gap giả do event không dành cho UI. Dùng scope riêng cho event `viewId`-specific khi cần.
- Nếu client yêu cầu sequence **đã hết retention, chưa tồn tại hoặc khác epoch**, Gateway trả lỗi có cấu trúc (`replay_unavailable`/`epoch_mismatch`) và yêu cầu **snapshot resync có watermark/epoch**; không tự bỏ qua gap hay nói đã relay chính xác.
- Luồng SSE live và JSON replay dùng **cùng danh tính event/sequence**, không sinh bản tin với sequence khác khi phát lại. Có thể mang `event_sequence` qua SSE `id` khi giao thức được triển khai, nhưng JSON body vẫn là contract nhận/cursor chính để kiểm tra.

## 4. Ma trận edge case bắt buộc, áp dụng đồng nhất trên cả bốn chiều

**Quy tắc chung của mọi ô:** bên nhận kiểm `scope + epoch + sequence + message_id + canonical body hash`; chỉ ACK `last_applied_sequence` liên tục sau khi đã xử lý/ghi nhận an toàn; bên gửi giữ nguyên message/receipt cho tới lúc có thể đối chiếu. Trong bảng, **Lệnh** là hai chiều App → Gateway / Gateway → Backend, còn **Event** là hai chiều Backend → Gateway / Gateway → App.

| Edge case | User App → Gateway | Gateway → Backend | Backend → Gateway | Gateway → User App |
| --- | --- | --- | --- | --- |
| **Đến đúng số kế tiếp** | Gateway nhận một lệnh hợp lệ, lưu receipt/queue rồi ACK | Backend kiểm và thực hiện qua API hiện có, trả receipt | Gateway kiểm và ghi event authoritative | UI kiểm, áp dụng state rồi cập nhật cursor |
| **Nhảy cóc `n → n+2` (mất `n+1`)** | Gateway chặn lệnh sau, báo `expected_sequence`; đối chiếu lệnh thiếu | Backend không chạy lệnh sau trước; Gateway đối chiếu lệnh thiếu | Gateway giữ event sau, hỏi backend lấy event gốc thiếu | UI giữ event sau, hỏi Gateway lấy event gốc thiếu |
| **Trùng cùng sequence/ID/body** | Trả receipt đã có, không xếp hai yêu cầu | Trả receipt cũ, không chạy lệnh hai lần | Bỏ qua event đã áp dụng, không tạo event Gateway thứ hai | Không render/áp dụng UI hai lần |
| **Cùng sequence/ID nhưng body khác** | `request_body_mismatch`, chặn lệnh | `request_body_mismatch`, chặn handoff | `event_body_mismatch`, chặn publish | `event_body_mismatch`, dừng cập nhật |
| **Đến ngược thứ tự / đồng thời tranh ACK** | Serialize theo lane; đợi/mismatch, không đảo order | Admission nguyên tử; không thực thi vượt cursor | Buffer bounded; chỉ publish prefix liên tiếp | Buffer bounded; chỉ apply prefix liên tiếp |
| **Mất ACK hoặc timeout sau khi gửi** | Tra `request_status` theo ID, không gửi lại thực thi | Đối chiếu backend receipt theo ID, không gọi lại API mù | Backend giữ event, Gateway hỏi read-only theo cursor | Gateway giữ event, App hỏi read-only theo cursor |
| **Đứt kết nối trong khi hai tiến trình vẫn sống** | Đối chiếu cursor và body trên cùng lane | Giữ Session owner, đối chiếu receipt/queue | Replay nguyên event từ log Backend | Replay nguyên event từ log Gateway |
| **Thiếu body trong replay log / quá retention** | Không đoán lại lệnh; báo `replay_unavailable`, reconciliation có thẩm quyền | Không chạy lại lệnh nếu không rõ ACK; `replay_unavailable` | Resync từ snapshot/event log Backend có watermark; nếu không thể, báo lỗi | Snapshot từ backend qua Gateway có watermark; không tự bỏ gap |
| **Sai stream/epoch/owner hoặc không có quyền** | Chặn, báo `epoch_mismatch`/`forbidden` | Chặn, giữ owner đúng Session, không failover | Chặn event sai owner/epoch; đối chiếu Backend | Chặn event sai scope/epoch; handshake/resync |
| **Sender/receiver crash** | Gateway chết: App fail-fast, không tự restart/gửi lại Send | Backend chết: Gateway fail-fast, không tự chuyển Session | Backend chết: Gateway báo upstream unavailable, không tạo event giả | Gateway chết: App báo lỗi, không tự kết nối thẳng Backend |
| **Backend từ chối sửa draft** | Gateway trả lỗi cho request sửa, không ACK sửa thành công | Backend trả lỗi `edit_draft`, không phát accepted edit | Không có authoritative `draft_edited` thành công | UI giữ nội dung đã xác nhận; không optimistic update |
| **Pause/Stop được user gửi nhưng chưa có backend event** | Gateway nhận `pause` hoặc `cancel`, ACK chỉ là request/queue receipt | Backend kiểm đúng Session owner/send ID, trả accepted hoặc lỗi; không suy diễn đã hoàn tất | Chỉ trạng thái `pausing/paused/resuming/running` hoặc shutdown/finalization thực do backend phát mới có authority | UI chỉ hiện trạng thái đang gửi lệnh cục bộ; **không công nhận paused/stopped** khi chỉ thấy Gateway ACK |
| **Pause/Stop mất ACK, đổi thứ tự hoặc lặp** | Phát hiện qua request ID/body/sequence; đối chiếu receipt, không tự tạo lệnh điều khiển mới | Chặn duplicate/mismatch; không gửi Stop/Pause sang backend khác hoặc vượt thứ tự control lane | Gateway lấy lại trạng thái/event chính xác theo backend event sequence; không tạo trạng thái giả | UI giữ trạng thái backend đã xác nhận gần nhất, replay event thiếu trước khi cập nhật, không kết luận Session đã dừng |
| **Đồng thời Stop, nhắn chen, Pause và Session Start** | Gateway xác thực và phân lane/sequence; các request cùng Session vẫn giữ ID/causal order | Chọn handoff **Stop P0 → intervention P1 → Pause P2 → Start P3** trong các request đủ điều kiện; không chuyển Session owner | Backend tiếp tục phát receipt/event đúng thứ tự nghiệp vụ đã thực hiện, không dựa vào thứ tự ưu tiên để giả event | UI áp dụng event authoritative theo sequence, không dự đoán kết quả từ priority |
| **Start backlog, gap sequence hoặc Stop đến sau Pause** | Stop đã đủ điều kiện không bị Start backlog chặn; request bị gap không được bypass; giữ phụ thuộc Pause/Stop nếu có | Scheduler chọn mức cao nhất trong các lệnh **đã đủ điều kiện**; không tái đánh số hay đẩy lệnh vượt gap cùng lane | Backend có thể từ chối Stop nếu đã `pausing/paused/resuming`, giữ nguyên state machine | UI nhận lỗi/trạng thái thực qua Gateway; không tự dừng hoặc tự resume |
| **Đường về có Stop/chen/Pause/Start cùng chờ** | App vẫn kiểm ACK/sequence theo lane, không tự suy đoán Stop thành công | Gateway giữ correlation giữa request và receipt; không phát ACK giả để nâng priority | **Backend event outbox ưu tiên P0 Stop > P1 intervention > P2 Pause > P3 Start** cho bản ghi có thẩm quyền đã sẵn sàng | Gateway tiếp tục relay/fan-out **P0 > P1 > P2 > P3** tới từng UI; receipt/event Start ở lane khác không được chặn Stop |
| **Đường về Stop event có sequence sau event Start trong cùng stream** | ID/correlation/causal order không đổi dù gán priority khác | Không tự chuyển owner hoặc viết lại sequence để tăng ưu tiên | Không bỏ event Start sequence thấp đã commit trong **cùng stream** để gửi Stop sequence cao; muốn vượt phải tách priority stream với cursor riêng | UI không được nhận 102 rồi bỏ qua 101; kiểm đủ prefix từng stream và quan hệ nhân quả trước khi thay đổi trạng thái |

### 4.1. Ràng buộc edge case ở từng hop

- **Request ID không thay thế sequence.** Khi lệnh đã queue nhưng chưa được backend ACK, `client_sequence` ở App → Gateway có thể đã được ACK bởi **Gateway Queue**; trạng thái `backend_accepted` vẫn đang chờ ở hop Gateway → Backend. Cần giữ **hai receipt riêng**, không coi ACK một hop là ACK hop sau.
- **Chặn gap không được deadlock mọi thao tác.** Các API `request_status`, `events_after`, health/reconciliation và quyền nhận snapshot là **read-only control-plane**, được xác thực nhưng đi lane riêng để vẫn có thể lấy chứng cứ và sửa gap của business lane. Không tự chèn một lệnh nghiệp vụ bù vào giữa.
- **Backend phải tạo sequence event trước khi đưa lên mạng.** Nếu Gateway đánh số sau khi nhận thì không thể biết đã mất event nào trên đường Backend → Gateway. Vì vậy log Backend và log Gateway đều bắt buộc; event do Gateway lưu phải tham chiếu `backend_event_id/sequence` để tránh fan-out trùng.
- **Sequence request từ Gateway → Backend là riêng.** Gateway có thể xếp hàng nhiều user/Session nhưng phải có lane/owner rõ ràng để không phá thứ tự nghiệp vụ; khi backend đã nhận một Session, mọi lệnh liên quan tiếp tục dùng backend đó. Không ghim user vĩnh viễn.
- **Mỗi client nhận các sự kiện có quyền riêng.** Sequence downstream là liên tục theo stream đã lọc, không tạo “mất giả” vì Gateway loại bỏ event không dành cho client. Replay/ACK của client A không được xóa hoặc tiết lộ dữ liệu của client B.
- **Replay không đồng nghĩa failover.** Nếu Gateway/Backend chết, không tự khởi động lại hoặc tiếp tục Session; read-only replay chỉ thực hiện khi các tiến trình cần thiết **đang sống** hoặc đã được **khởi động lại thủ công** với log/epoch hợp lệ.
- **Pause/Stop là request có side effect:** UI gửi `pause` (theo `conversationId + sendId`) hoặc Stop/`cancel` theo API hiện có tới Gateway, **không gọi backend trực tiếp**. Gateway kiểm sequence rồi chuyển đến đúng backend Session owner, theo **Stop P0 > Intervention P1 > Pause P2 > Session Start P3**. Stop không được kẹt sau intervention/start; Pause đứng sau intervention nhưng trước start. Phản hồi `accepted` không chứng minh Native đã paused hoặc Session đã ended; Backend phát activity/finalization → Gateway kiểm `backend_event_sequence` → phát `event_sequence` cho từng UI → UI kiểm cursor và cập nhật. Không được bypass sequence/ACL/causal order để ưu tiên.
- **Priority phải áp dụng chiều về giống chiều đi:** mỗi sender ở **App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App** phân loại bản ghi đủ điều kiện và ưu tiên P0/P1/P2/P3. Backend → Gateway phải ưu tiên phát receipt/event Stop, nhắn chen, Pause trên phản hồi khởi tạo Session; Gateway → App ưu tiên chuyển các event tương ứng tới từng UI có quyền. Đây là **transport scheduling**, không thay nghiệp vụ backend hoặc ép Native hoàn tất Stop.
- **Ưu tiên không được phá exact replay:** các priority lane/stream nếu cần vượt nhau phải có `stream_id`, `epoch`, `sequence`, `last_applied_sequence` và replay log riêng. Khi đã commit một event với sequence trong stream, không đổi số/chuyển stream để tăng ưu tiên; không phát 102 thay 101 còn thiếu cùng stream. Đảm bảo thứ tự state transition phụ thuộc bằng correlation/causal watermark/snapshot có thẩm quyền; ACK của lane khác không thay ACK bản tin còn thiếu.

## 5. Tương tác với sửa draft, Gateway Queue và fail-fast V1

```text
User edit_draft(seq request 82) -> Gateway Queue -> backend nhận và áp dụng
Backend trả draft đã sửa -> Gateway ghi event_seq 101 -> relay tới UI
UI đang ở 100, mất event 101, nhận 102 -> GIỮ 102, KHÔNG ÁP DỤNG
UI POST events_after(after_sequence 100, epoch) -> Gateway trả bản gốc 101
UI áp dụng 101, rồi 102 -> cursor 102 -> báo về Gateway khi lấy tiếp
```

- Gateway Queue chỉ điều phối **request**, không thay Backend InterventionQueue, native proof, queue DB/stream. `client_sequence` được kiểm tra trước handoff; `event_sequence` chỉ xác định thứ tự thông tin **đã được xác nhận** ở chiều trả về.
- Mất một event **khi Gateway và backend vẫn hoạt động** là lỗi đường truyền/đồng bộ; replay từ log là thao tác đọc, **không phải retry gửi yêu cầu nghiệp vụ**.
- Gateway/backend **chết** vẫn áp dụng chính sách **fail-fast V1: không tự restart, không tự failover, không replay Send hoặc tự tiếp tục Session**. Replay đọc event sau khi dịch vụ được khởi động lại thủ công là chuyện khác với tự khôi phục tiến trình. Replay chỉ có thể tiếp tục nếu log và epoch còn hợp lệ.
- Một event không được đến UI sửa draft chỉ vì Gateway nhận lệnh: **backend `edit_draft` accepted/applied → Gateway tạo/ghi event sequence → Gateway relay → UI kiểm tra sequence → UI cập nhật**.
- Tương tự, event `paused`/`running` hoặc kết thúc Session không được Gateway tự tạo từ receipt Pause/Stop. **Backend activity/status/finalization → Gateway lưu & relay → UI kiểm sequence → UI mới cập nhật trạng thái có thẩm quyền**. Trong khi chờ, UI có thể có trạng thái *nút đang gửi/đang xử lý*, không được thay bằng kết quả giả. Nếu backend từ chối Stop khi `pausing/paused/resuming`, Gateway phải chuyển nguyên lỗi.

## 6. Trạng thái mã hiện tại và kiểm thử bắt buộc

**Đã có primitive `lib/sequence-replay` (42/42 test PASS) và SQLite `lib/sequence-journal` (23/23 test PASS), nhưng CHƯA có giao thức Gateway sequence/replay trong production.** Primitive cho sender/receiver/cursor/ACK/gap/mismatch/replay trong RAM; journal độc lập giữ envelope/ACK/receipt trên đĩa, trong phạm vi 4 hop. Bài test 4-hop hiện dùng backend mô phỏng; chưa nối adapter HTTP/SSE hoặc sửa Chat Workspace đang chạy. Theo [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), cần compose journal + sequence vào Gateway, kiểm tra quyền và dùng backend thật trước khi gọi là V1 hoàn tất. **Journal không tạo transaction atomic với nghiệp vụ/backend, không tự replay Send khi mất ACK.** Đối chiếu mã hiện hành:

- `package/chat-workspace/src/server.shared_leaf.ts`: `emit(event)` phát `data: JSON` tới socket SSE, **chưa có SSE event ID/Gateway global sequence hoặc replay log**; socket bị backpressure được đóng để client resync.
- `package/chat-client/src/resync.public.ts`: hiện gọi snapshot resync khi reconnect/focus, bảo vệ event live đang tới trong thời gian đọc; **chưa có logic gap detection bằng sequence/cursor**.
- `package/chat-workspace/src/backend/host.public.ts`: `resync` trả snapshot paging/activities có thẩm quyền; các sequence nội bộ native/dispatcher **không tương đương sequence phát tới client**.
- `package/chat-workspace/src/backend/intervention_queue.ts`/`host.public.ts`: backend xử lý `edit_draft` và chỉ publish thay đổi sau khi cập nhật; Gateway không được phát event edit thành công trước đó.
- **Chưa có** hợp đồng/receipt `Gateway → Backend` với `backend_request_sequence` và `Backend → Gateway` với `backend_event_sequence` + replay log. Cả hai phải triển khai và kiểm tra như hop public, **không chỉ thêm sequence cho SSE từ Gateway tới UI**.

**Các test bắt buộc V1:** chạy **toàn bộ các hàng trong ma trận mục 4 lần lượt cho cả bốn chiều**, gồm gap/duplicate/mismatch/ACK mất/sai epoch/thiếu retention/backend từ chối/crash. Kiểm chứng đặc biệt `Backend → Gateway` mất event 101, nhận 102 thì Gateway lấy 101 từ Backend **trước** khi relay xuống UI; `Gateway → Backend` mất ACK lệnh sửa thì đối chiếu receipt **không thực thi sửa lần hai**; `Gateway → App` nhận 102 trước 101 thì UI đợi replay; `App → Gateway` hai sửa cùng ID khác body phải bị chặn. **Bổ sung Pause/Stop và ưu tiên hai chiều:** UI nhấn Pause/Stop ⇒ chỉ gửi request qua Gateway; ACK Gateway hoặc backend `accepted` chưa là Pause/Stop hoàn tất; event `pausing`/`paused`/shutdown-finalized từ Backend đi qua Gateway với sequence tới mọi UI, timeout/duplicate không tự chạy lại, backend từ chối trong trạng thái không hợp lệ phải phản ánh đúng. **Đồng thời có Stop/nhắn chen/Pause/Start đủ điều kiện thì cả handoff lẫn Backend→Gateway→UI relay phải đạt P0→P1→P2→P3**; Start backlog không chặn receipt Stop, nhưng không vượt sequence trong cùng stream; hai UI cursor riêng, không phá causal order. Session affinity không đổi. Thử với nhiều UI/device, nhiều backend, `max_users` và chính sách fail-fast.

**Kết luận:** **Một cơ chế và một ma trận edge case, thực thi riêng trên CẢ 4 CHIỀU.** Mỗi receiver tự kiểm và báo `last_applied_sequence`; mỗi sender lưu body bất biến và cho đọc lại phần thiếu. Client và Gateway đều phát hiện mismatch, Backend cũng kiểm Gateway và cung cấp event replay cho Gateway. Chỉ relay chính xác khi hop gửi còn log chứa body gốc; không tự retry lệnh có side effect, không tự khôi phục tiến trình. Backend tiếp tục là nguồn sự thật, Gateway là tầng định tuyến/relay, UI chỉ áp dụng theo thứ tự đã xác nhận.
