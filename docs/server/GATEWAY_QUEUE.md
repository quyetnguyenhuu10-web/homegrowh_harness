# Hàng đợi riêng của API Gateway — Session Start & Intervention

> **Quyết định kiến trúc V1, chưa triển khai.** Hàng đợi này **thuộc Gateway**, độc lập hoàn toàn với hàng đợi/điều phối của Chat Workspace Backend và Native Session. Gateway chỉ quyết định **khi nào yêu cầu được phép đi đến backend**, không quyết định rằng tin nhắn đã được model tiếp nhận hoặc đã được đưa vào timeline.
>
> Đã đối chiếu trực tiếp mã nguồn Chat Workspace và SDK trước khi chốt contract (xem mục 6). Chính sách này phải đi cùng [LOAD_BALANCING.md](LOAD_BALANCING.md), [SERVER_ARCHITECTURE_MODELS.md](SERVER_ARCHITECTURE_MODELS.md).
> **Đồng bộ thứ tự V1:** **cùng cơ chế và ma trận edge case áp dụng cho cả 4 chiều** App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App. Mỗi hop có sequence/body/receipt/cursor riêng; queue ACK không thay backend ACK. Xem [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md).

## 1. Hai loại yêu cầu Gateway phải xếp hàng

| Loại | Khi nào vào hàng đợi Gateway | Handoff khi Gateway cho qua |
| --- | --- | --- |
| **Yêu cầu đầu Session** (`session_start`) | Client yêu cầu tạo một Session/Send mới; chờ xác thực, admission, giới hạn tải/user và owner/DB lease phù hợp | Chuyển qua API **Send bình thường của Chat Workspace** (`send`/Send owner), không gọi thẳng Native Runtime |
| **Yêu cầu nhắn chen trong Session** (`intervention`) | Client gửi tin nhắn chen **hoặc sửa/xóa/xác nhận bản nháp nhắn chen**; mỗi thao tác do user gửi là **một request riêng** đi qua Gateway | Đi tới **cơ chế nhắn chen bình thường của backend** (`queue_draft`, `edit_draft`, `remove_draft`, `confirm_draft` theo đúng thao tác), không biến thành `send` thường, không gọi thẳng `enqueue_user_message` |

Hai loại có thể là các loại bản ghi trong **một hàng đợi Gateway**, hoặc hai phân vùng logic trong cùng owner; không bắt backend sao chép hàng đợi này. Mỗi bản ghi cần ít nhất `request_id/input_id` ổn định, `user_id`, `conversation_id`, loại yêu cầu, thời điểm nhận và trạng thái Gateway. Với nhắn chen, cần liên hệ đúng `session_id/send_id` hiện hành để không chen nhầm phiên; mọi ID và quyền phải được xác minh ở Gateway.

**Mỗi lần user sửa draft vẫn là một request mới tại Gateway** với `request_id` riêng, ngay cả khi chỉ thay nội dung cùng một `draftId`. Hai lần sửa là hai request Gateway, nhưng **không phải hai Send hay hai AI Session mới**. Sửa, xóa, xác nhận thuộc nhóm `intervention`, không phát sinh một loại Session thứ ba. Mọi thao tác đều phải qua Gateway để xác thực, giữ thứ tự, định tuyến đúng backend và thống kê request; client không gọi trực tiếp API backend.

**Bất biến xác nhận sửa:** Chỉ khi Chat Workspace Backend **chấp nhận và áp dụng `edit_draft` thành công** thì Gateway mới được phát kết quả/sự kiện sửa tới các client của user có quyền; **UI chỉ cập nhật nội dung draft sau xác nhận thành công của backend qua Gateway**. Gateway nhận request hoặc cho qua queue không phải là xác nhận sửa; UI không cập nhật lạc quan nội dung draft trước ACK có thẩm quyền.

**Giới hạn phạm vi:** Gateway không sở hữu hàng đợi tool, lịch sử, timeline, draft đã chuyển giao, native mailbox hoặc Session Runtime. Hai nhóm request **đầu Session** và **nhắn chen** vẫn có Gateway Queue riêng. **Pause/Stop là API điều khiển riêng từ user, vẫn bắt buộc qua Gateway**; scheduler chọn thứ tự xử lý **cả đường đi lẫn đường về** theo chính sách **Stop > nhắn chen > Pause > bắt đầu Session mới**. Request ID, sequence, ACK/receipt và owner routing vẫn bắt buộc cho mọi lệnh có side effect; xem mục 2.C và mục 3.1.

## 2. Handoff phải qua đường thực thi sẵn có của backend

### A. Request đầu Session

```text
Client: Start Session / Send đầu tiên
  -> Gateway: Auth + ACL -> Gateway Queue (session_start, pending)
  -> Gateway: Capacity/`max_users` + Session owner/DB lease admission
  -> Chọn đúng một Backend (reservation)
  -> Chat Workspace: API send -> SendRequestOwner
  -> Session Runtime / event / RAM / DB theo luồng bình thường
```

- Gateway cho qua **chỉ** là quyền chuyển tiếp tới Chat Workspace; chưa phải backend accepted, native started, model completed hay DB committed.
- Backend giữ nguyên validation, model/permission selection, Send ID/idempotency, Session lifecycle và các hàng đợi nội bộ. Khi backend đã nhận, **Session affinity** giữ toàn bộ Session tại backend đó đến khi finalization.
- Nếu cùng conversation đã có Send/Session hoạt động, Gateway **không** được tự gửi thêm một `send` cạnh tranh; phải giữ request chưa được nhận ở Gateway hoặc áp dụng một quy tắc xử lý được định nghĩa riêng, không tự thay nó thành native intervention.

### B. Request nhắn chen trong Session đang chạy

```text
Client: Nhắn chen
  -> Gateway Queue (intervention, pending)
  -> Gateway cho phép handoff
  -> Backend đang giữ Session: queue_draft
  -> Backend InterventionQueue: queued / editable
  -> User/flow hợp lệ: confirm_draft
  -> Backend: control.enqueueUserMessage
  -> Native Session: enqueue_user_message
  -> Native: user_message_request_accepted (Request inclusion proof)
  -> Backend: xác nhận draft, tạo đúng một user row qua Session RAM/event lane
```

**Bất biến bắt buộc:** **Kể cả khi Gateway đã cho qua, yêu cầu nhắn chen không được gửi thẳng vào model, không được gọi trực tiếp Native `enqueue_user_message`, không được bỏ qua `queue_draft`/`confirm_draft`/native proof.** Gateway chuyển yêu cầu đến tính năng nhắn chen vốn có của backend; backend quyết định và chứng minh thời điểm nội dung thực sự đi vào Request.

- `queue_draft` hiện tạo một draft **editable, text-only** tại backend, chưa phải xác nhận đã có tin nhắn trong Request. Gateway không được tự phát `draft_confirmed`, user bubble hoặc completion.
- **User sửa draft**: từng thao tác sửa được Gateway tiếp nhận như một request độc lập. Nếu draft đã được backend nhận, Gateway chuyển tiếp `edit_draft(conversationId, draftId, text)` tới **đúng backend đang giữ Session**; backend là nơi quyết định draft có còn được sửa hay không. Không cập nhật một bản sao Gateway rồi coi như backend đã sửa thành công.
- Nếu draft gốc **vẫn còn chờ ở Gateway, chưa handoff**, request sửa vẫn đi qua Gateway nhưng **chỉ được xếp hàng chờ**; Gateway không tự chấp nhận sửa hoặc trả ACK sửa thành công. Sau khi backend nhận `queue_draft` gốc, Gateway chuyển từng `edit_draft` theo thứ tự và chờ backend xác nhận **từng request** rồi mới thông báo cho UI. Không gộp nhiều lần sửa thành một thay đổi rồi coi như tất cả đã được backend chấp nhận.
- Phải bảo toàn thứ tự `queue_draft` → `edit_draft` → `confirm_draft`/`remove_draft` của cùng draft. Nếu draft đã submitting/được Native chấp nhận, backend có quyền từ chối sửa; Gateway phải chuyển lỗi rõ ràng, không âm thầm ghi đè hoặc gửi thành Send mới.
- **Đường phản hồi sửa là bắt buộc:** `backend edit_draft accepted/applied → Gateway nhận kết quả hoặc sự kiện draft_queue authoritative → Gateway định tuyến/fan-out theo user_id, conversation_id và quyền view → UI người dùng cập nhật`. Chỉ chuyển tới client được phép, gồm các thiết bị đang xem cùng draft; không để client nhận sửa hoặc tự phát sự kiện giả để cập nhật trước backend.
- Nếu backend từ chối, timeout hoặc chưa có xác nhận chắc chắn, Gateway chuyển lỗi/trạng thái chưa xác định phù hợp; UI **giữ nguyên nội dung draft đã được backend xác nhận gần nhất**, không coi sửa thành công. Khi nhận phản hồi/event không đúng thứ tự, UI đối chiếu ID và revision/sequence có thẩm quyền (cần bổ sung vào contract nếu chưa có) để không ghi đè bản mới bằng bản cũ.
- `confirm_draft` là bước của cơ chế backend sẵn có; Gateway chỉ relay lệnh xác nhận thực sự của người dùng hoặc workflow đã có quyền theo hợp đồng, **không tự coi việc hết lượt chờ Gateway là lệnh confirm**.
- Native trả ACK `queued` hoặc `duplicate` **chưa đủ** để backend xóa draft. Chỉ `user_message_request_accepted` có ID/owner hợp lệ mới là bằng chứng inclusion; backend tự quản lý render và persistence.
- Nếu Session EOF trước khi draft backend được xác nhận, **cơ chế backend hiện tại** có thể nâng draft chưa gửi thành **một Send kế tiếp theo FIFO**, sau khi native close + RAM handoff. Gateway không được tự làm thay hay chạy song song Send đó.
- Khi backend tự tạo Send kế tiếp bằng cơ chế EOF này, Gateway phải nhận biết Send/Session owner mới từ receipt/event có thẩm quyền và tiếp tục route tới **backend đã tạo Send đó**. Đây không phải một request mới đang chờ trong Gateway Queue; tuyệt đối không đưa cùng draft quay lại Gateway để chạy lần thứ hai.
- Nếu Session đã kết thúc **trước khi Gateway kịp handoff** thì `queue_draft` có thể từ chối vì không còn active Session. Gateway phải giữ trạng thái lỗi/không được nhận rõ ràng, không âm thầm gọi `send` để biến nội dung chen thành một Session mới; điều kiện xử lý lại cần một yêu cầu/ý định hợp lệ riêng.
- Đối với nhắn chen chứa image/attachment hoặc settings không được schema `queue_draft` chấp nhận, không được tự bỏ dữ liệu hoặc lách qua endpoint khác. Phải trả validation rõ ràng và giữ tính toàn vẹn nội dung gốc tại phía client/Gateway theo chính sách được triển khai.

### C. API điều khiển Pause và Stop từ user (không phải Send/Intervention)

**Mọi thao tác nhấn Pause hoặc Stop từ bất kỳ client nào đều là một API request độc lập**, có `request_id`, `client_sequence` và JSON body. Client chỉ được gửi tới Gateway; Gateway xác thực user, kiểm tra quyền hội thoại, đúng `sendId`/Session owner và chuyển qua `backend_request_sequence` tới **backend đang giữ Session**. Không gọi Native Runtime trực tiếp, không chọn backend mới vì node cũ bận.

```text
User nhấn Pause / Stop
  -> App gửi API request (request_id, sequence, conversationId, sendId khi cần)
  -> Gateway: auth + ACL + sequence/mismatch + Session owner routing
  -> Backend owner: pause({conversationId, sendId}) / cancel({conversationId})
  -> Backend kiểm tra trạng thái, quyết định nhận/từ chối; phát activity/control event
  -> Backend → Gateway: receipt/event có sequence do backend cấp
  -> Gateway kiểm prefix, lưu và relay có outgoing sequence tới đúng UI
  -> UI kiểm sequence và cập nhật theo trạng thái backend đã xác nhận
```

- **Pause:** API backend hiện là `pause` và yêu cầu `sendId` khớp Session đang chạy. Gateway không tự coi request đến nơi hay HTTP ACK là đã pause xong. Backend có thể phát trạng thái **`pausing`** trước khi Native xác nhận; đây là trạng thái **đang xử lý** có thẩm quyền, không phải `paused`. Chỉ backend mới xác định sự kiện Pause hoàn tất hay bị từ chối.
- **Stop:** Tên nghiệp vụ trên UI là **Stop**, tên API backend hiện có là **`cancel`**. `{accepted:true,sendId}` chỉ chứng minh backend nhận **ý định dừng**, không phải đã dừng xong. UI được hiển thị trạng thái **đang dừng** khi có tín hiệu pending từ backend, nhưng **chỉ hiển thị kết thúc** sau khi Backend phát trạng thái kết thúc/finalization có thẩm quyền qua Gateway.
- **Chống giả xác nhận:** Gateway không được tự phát `paused`, `cancelled`, `completed` hoặc tự đóng Session vì đã forward lệnh; UI không được biến ACK của Gateway Queue/HTTP thành trạng thái cuối cùng. Có thể có trạng thái local cho *nút đang gửi request*, nhưng không thay thế activity của backend.
- **Ưu tiên có chủ đích:** Stop được xếp **cao hơn tin nhắn chen**; nhắn chen **cao hơn Pause**; cả ba đều **cao hơn khởi tạo Session mới**. Gateway có control lane có thể phục vụ Stop ngay khi đủ điều kiện, không để một hàng đợi bắt đầu Session mới chiếm hết năng lực xử lý. Pause vẫn là lệnh điều khiển và đi đúng backend, nhưng **không vượt tin nhắn chen đã đủ điều kiện** chỉ vì nằm trong control lane. Không được phá thứ tự các lệnh có quan hệ nhân quả (Pause rồi Resume/Stop), không tự sửa trạng thái để ép Stop được nhận.
- **Ràng buộc trạng thái:** Backend hiện từ chối Stop khi Session đang `pausing/paused/resuming`; chỉ backend quyết định có thể nhận Pause, Stop hoặc Resume tại thời điểm thực thi. Gateway chuyển nguyên lỗi để UI phục hồi đúng, **không tự ép Stop thành công, không tự resume để stop**.
- **Timeout/mất ACK:** Dù gateway đã chuyển lệnh, backend có thể đã nhận; phải hỏi `request_status`/receipt và đối chiếu event đúng `sendId` thay vì tự gửi lại Pause/Stop. Nếu chưa xác định thì hiển thị chưa xác định/mất kết nối, không biến thành `paused` hay `stopped`.
- **Đa thiết bị:** Gateway fan-out trạng thái do backend phát cho **mọi UI có quyền** đang xem Session; thiết bị không nhấn nút cũng nhận đúng trạng thái. Từng UI kiểm sequence và cursor riêng trước khi cập nhật.

## 3. Bốn tầng queue/receipt là độc lập

| Tầng | Ai sở hữu | Chức năng | Ý nghĩa một ACK |
| --- | --- | --- | --- |
| **Gateway Queue** (mới, V1) | Gateway | Chờ admission/định tuyến **Session đầu** và **nhắn chen** | Gateway đã ghi nhận request vào hàng đợi **của Gateway**, chưa hề chứng minh backend nhận |
| **Backend InterventionQueue** (đã có) | Chat Workspace | Draft theo conversation/Send: FIFO, edit/remove/confirm, fallback next normal Send tại EOF | `queue_draft` chỉ xác nhận draft nằm trong hàng đợi **backend** |
| **Native Session message queue** (đã có) | Session Runtime | Nhận `enqueue_user_message` sau khi backend confirm draft | Native ACK `queued/duplicate` chưa phải inclusion proof; phải chờ event xác nhận Request |
| **Backend scheduler/DB/stream queues** (đã có) | Chat Workspace / library registry / dispatcher | Điều phối năng lực xử lý nghiệp vụ, persistence và stream theo các lane | ACK của lane không thay thế ACK Session hoặc proof tin nhắn |

Trong source hiện tại, `createLibraryRegistry` còn có các lane `database`, `stream`, `control` với giới hạn active/queued riêng. **Hàng đợi Gateway không được dùng thay hoặc hợp nhất với các lane này**, cũng không dùng thay backend draft/native mailbox. Một request có thể đã rời Gateway Queue nhưng vẫn chờ trong một hàng đợi backend, hoàn toàn hợp lệ.

### 3.1. Thứ tự ưu tiên Gateway V1 (bắt buộc)

**User có Session đang hoạt động phải được Gateway phục vụ ưu tiên hơn request bắt đầu Session của user bất kỳ — theo CẢ HAI CHIỀU.** Scheduler áp dụng cùng mức ưu tiên cho request **User → Gateway → Backend** và phản hồi/receipt/event đã được backend xác nhận **Backend → Gateway → User**. Chỉ chọn bản ghi **đã xác thực, đủ quyền, có owner hợp lệ và không bị chặn bởi sequence/phụ thuộc**.

| Ưu tiên | Đường đi: User → Gateway → Backend | Đường về: Backend → Gateway → User |
| --- | --- | --- |
| **P0 — cao nhất** | **Stop** (`cancel`) tới Session owner | Receipt, lỗi, thay đổi trạng thái đang dừng và finalization **do backend phát** liên quan Stop |
| **P1** | **Nhắn chen**: `queue_draft` / `edit_draft` / `remove_draft` / `confirm_draft` | Receipt, lỗi, `draft_queue`, bằng chứng inclusion và các cập nhật nhắn chen có thẩm quyền |
| **P2** | **Pause** (`pause`) tới Session owner | Receipt, lỗi và activity `pausing` / `paused` do backend xác nhận |
| **P3 — thấp nhất** | **Bắt đầu Session mới** (`send`) sau admission | Receipt, lỗi và sự kiện khởi tạo Session mới |

- **Ưu tiên áp dụng ở cả bốn hop**: (1) App → Gateway: nhận/điều phối request; (2) Gateway → Backend: handoff; (3) Backend → Gateway: chuyển receipt/event có thẩm quyền; (4) Gateway → App: relay/fan-out. **Bên gửi từng hop** phải có bộ lập lịch gửi theo mức ưu tiên, **bên nhận** vẫn kiểm sequence và xác nhận liên tiếp. Gateway không thay đổi thứ tự xử lý nghiệp vụ bên trong Backend InterventionQueue, Native Session hoặc các scheduler lane nội bộ; chỉ ưu tiên *vận chuyển* phần đã sẵn sàng, không tự tạo receipt/event.
- **Đường về được ưu tiên độc lập với đường đi:** một phản hồi Stop đã sẵn sàng không phải chờ response Start đang tồn đọng; tương tự phản hồi nhắn chen vượt phản hồi Pause, phản hồi Pause vượt phản hồi Start, **chỉ khi không vi phạm sequence và quan hệ nhân quả**. Các thông báo stream thông thường của Session đang hoạt động vẫn được bảo vệ tài nguyên so với Start backlog; không tự gán chúng vào P0/P1/P2 nếu không có correlation/type đủ rõ.
- **Phân loại sự kiện bằng nguồn tin đáng tin cậy**: `request_id`, `conversation_id`, `session_id/send_id`, `event_type` và receipt/owner mapping do backend xác nhận; **không** để client tự ghi `priority=P0` trong JSON body rồi được tăng ưu tiên. Một event có thể liên quan nhiều thao tác: phải dựa trên ý nghĩa nghiệp vụ/quan hệ nhân quả, không chỉ dựa vào nhãn client hoặc tên user.
- **Sequence và ưu tiên phải cùng đúng:** không được bỏ event có sequence thấp để relay event sequence cao hơn trong **cùng stream**. Thiết kế các **priority lane/stream có sequence, epoch, cursor, replay log riêng** khi cần ưu tiên độc lập; nếu dùng một stream liên tục thì phải giữ thứ tự gốc, chấp nhận không vượt trong stream đó. Việc đặt lane không được thay đổi thứ tự state transition phụ thuộc hoặc tạo event giả; UI reconcile theo ID/causal order và watermark có thẩm quyền.
- **Không ưu tiên lại event đã chốt sequence bằng cách âm thầm đổi số:** việc chọn lane/đặt sequence vận chuyển phải diễn ra theo contract trước khi phát ra; exact replay trên mỗi hop phải giữ nguyên `stream_id`, `epoch`, sequence và body gốc. Không thay số chỉ để đẩy Stop lên trước một event đã commit trong cùng stream.
- **Không lấy `client_sequence` toàn cục làm lý do để Stop bị kẹt sau các request Start/Intervention không cùng phụ thuộc:** phải dùng scope/lane sequence phù hợp theo hợp đồng bốn chiều, giữ ACK/cursor/idempotency cho từng lane. **Không bỏ qua lỗ hổng sequence trong cùng lane** hoặc thực thi đảo các request phụ thuộc nhân quả; request chưa đủ điều kiện không được “vượt hàng” bằng cách bỏ kiểm sequence.
- **Giữa các request cùng mức ưu tiên:** giữ thứ tự FIFO theo hàng đợi và thứ tự lệnh của cùng user/conversation/Session; việc scheduler chọn mức ưu tiên cao **không cho phép sửa hoặc xóa** request mức thấp đã nhận.
- **Stop không có nghĩa được backend nhận vô điều kiện:** nếu backend hiện đang `pausing/paused/resuming` hoặc Session đã kết thúc, Gateway vẫn chuyển/đối chiếu đúng owner nếu hợp lệ về danh tính; **backend tự từ chối theo state machine**, Gateway không tự resume, giả cancel thành công hay chuyển sang backend khác.
- **Resume và các API điều khiển khác:** vẫn qua Gateway, theo thứ tự nhân quả và sequence; thứ tự P0–P3 ở trên chỉ định rõ ba hành vi đang được ưu tiên và request Start, **không tự suy đoán một mức ưu tiên mới cho Resume**.
- **Không biến ưu tiên thành công nhận thành công:** Stop/Intervention/Pause được dispatch trước không có nghĩa đã được backend nhận hay Native thực thi. Đường về chỉ ưu tiên **receipt/event thực do backend xác nhận**, không biến Stop ACK thành Session completed hoặc Pause ACK thành paused.
- **Bảo vệ tải cả hai chiều:** áp quota/buffer/rate-limit và dành năng lực handoff **lẫn** event relay cho P0/P1/P2 để P3 backlog không chiếm hết tài nguyên; đồng thời tránh để backlog P3 bị bỏ đói vô hạn khi có dòng P0/P1/P2 liên tục (cơ chế fairness/giới hạn thời gian chờ cần được kiểm thử, không đảo thứ tự ưu tiên đã chốt đối với bản ghi cùng lúc sẵn sàng). Không tự khởi động lại khi Gateway/backend chết; V1 fail-fast.

## 4. Ownership, thứ tự, trạng thái và capacity

- **Phân tách quyền sở hữu:** Gateway sở hữu yêu cầu **cho đến handoff được backend xác nhận**; backend sau đó sở hữu draft hoặc Send và giữ nguyên toàn bộ state machine của mình. Gateway chỉ lưu correlation/route/receipt, không lưu một timeline thứ hai.
- **Không ghi nhận hai lần:** dùng ID đầu vào ổn định và handoff idempotent; tránh enqueue hai lần khi hai client hoặc timeout cùng tham gia. Backend đã có kiểm tra identity/content của draft và Send; Gateway vẫn cần chống trùng ở biên riêng.
- **Sequence + JSON body trên cả 4 chiều:** user gửi request tạo/sửa/xóa/xác nhận draft có `client_sequence` và hash; Gateway gửi tới backend với `backend_request_sequence` riêng; Backend gửi event/ACK với `backend_event_sequence`; Gateway kiểm đầy đủ rồi mới cấp `event_sequence` đến App. **Cả Gateway, Backend và App đều tự kiểm sequence khi nhận**, báo cursor để đọc lại phần thiếu từ đúng sender, không tự thực thi lại Send hoặc nhắn chen. Gateway Queue ACK không được tính là backend accepted; UI chỉ cập nhật draft sau backend accepted và đủ sequence liên tiếp. Ma trận edge case trong [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md) áp dụng cho từng hop.
- **Control lane và priority:** `pause` và `cancel` (UI: Stop) cũng là API request user và phải qua đủ 4 chiều cùng sequence/receipt/replay/ACK. Stop = **P0**, nhắn chen = **P1**, Pause = **P2**, bắt đầu Session = **P3**; không để Pause vượt P1 chỉ vì cùng control lane với Stop. Không cập nhật activity final trước backend event.
- **Định tuyến:** Session đang chạy luôn tới backend đã nhận. Không đưa intervention vào backend khác vì backend đó còn slot hoặc nhanh hơn; `max_users` điều tiết admission của user mới, không đẩy nhắn chen ra khỏi Session owner.
- **Thứ tự:** bảo toàn thứ tự của các intervention cùng conversation/Session lúc chuyển giao; không tự đảo thứ tự hoặc tự confirm. Chính sách công bằng giữa các user/conversation khác nhau là quyết định scheduler riêng, không sửa thứ tự backend FIFO.
- **Đếm request:** mỗi lần user tạo, sửa, xóa hoặc xác nhận bản nháp là một request Gateway có receipt/lỗi riêng. Số request Gateway không đồng nghĩa với số bản nháp, số Send hay số tin nhắn thực sự được Native đưa vào Request.
- **Đếm Pause/Stop:** mỗi lần user nhấn Pause hay Stop là một request có identity/sequence riêng ở Gateway; **không** tạo Send hoặc AI Session mới và **không** bỏ qua backend Session control. Idempotency phải chống thực thi lại ngoài ý muốn khi ACK mất.
- **Authority UI:** Với sửa draft, **UI không optimistic update**; Backend `edit_draft` thành công là điều kiện tiên quyết, Gateway chỉ phát thông tin đã xác nhận tới user/client liên quan. Backend `draft_queue` là nguồn trạng thái của draft sau handoff, không có bản sao Gateway được phép thắng.
- **Trạng thái trình bày:** phân biệt `gateway_queued`, `gateway_dispatching`, `backend_accepted` (Send/draft), `native_included` (chỉ nhắn chen sau proof) và `completed/failed`. Đây là **contract trạng thái đề xuất**, không giả định enum protocol hiện tại đã chứa các giá trị này.
- **Backpressure:** khi backend đạt `max_users`/capacity hoặc đang bận, request đủ điều kiện có thể đứng chờ **Gateway Queue** thay vì bị đẩy vào backend. Gateway Queue cũng phải có quota/timeout/rate limit và lỗi `queue_full`/`overloaded` rõ ràng khi không thể tiếp nhận; các thông số cụ thể sẽ được chốt trong implementation.
- **Không tự bypass:** việc queue đã có chỗ, đến lượt hay được load balancer cho qua không cho Gateway quyền tự chạy `start_request`, tự insert một user row, hay gọi provider trực tiếp.

## 5. Fail-fast V1 và trường hợp mơ hồ

- Gateway hoặc backend chết: **fail-fast, báo lỗi rõ ràng, không tự restart, không tự failover và không tự replay** yêu cầu; giữ/đối chiếu receipt để không làm phát sinh Send hoặc intervention trùng sau khi người dùng khởi động lại thủ công.
- Gateway Queue accepted không phải Backend accepted. Backend `queue_draft` accepted không phải Native Request included. Timeout/ACK mất có thể để lại **trạng thái chưa xác định**; không dùng timeout để tự phát lại và không kết luận draft đã bị xóa.
- Khi backend chết giữa Session, bản ghi intervention liên quan **không được chuyển sang backend khác**; chỉ xử lý thủ công sau xác minh owner và trạng thái thực tế.
- Chính sách queue lưu RAM hay bền vững, khả năng phục hồi các **request chưa handoff** sau restart và TTL là quyết định implement riêng; **V1 không được giả định có khôi phục tự động**.

## 6. Mã nguồn đã đối chiếu

1. `package/chat-client/src/send.public.ts`: nhánh `isRunning` gọi `queue_draft` (text-only); nhánh bình thường gọi `send`.
2. `package/chat-workspace/src/ui/runtime.public.tsx`: thao tác user sửa gọi `edit_draft` qua transport `call()`, xóa gọi `remove_draft`, xác nhận gọi `confirm_draft`; Pause gọi `pause` (và Resume gọi `resume`). Khi triển khai V1, transport này phải đi qua Gateway.
3. `package/chat-workspace/src/backend/host.public.ts`: `queue_draft`/`edit_draft`/`remove_draft`/`confirm_draft`; `confirmDraft` chuyển sang `control.enqueueUserMessage`; `onReleased` gọi `prepareNextSend` rồi mới `sendOwner.send` theo luồng Send thông thường. `pause`/`resume` kiểm soát đúng `sendId`, phát activity `pausing/paused/resuming/running`; `cancel` nhận ý định Stop, không đồng nghĩa Session đã kết thúc.
4. `package/chat-client/src/send.public.ts`: lệnh UI Stop `/cancel` đi qua request `{method:"cancel",conversationId}`; hiện có local `optimisticCancel`, **Gateway V1 phải phân biệt trạng thái nút đang gửi với kết quả/backend activity authoritative**, không coi local optimistic là Session đã dừng.
5. `package/chat-workspace/src/backend/intervention_queue.ts`: draft gắn conversation và Send, FIFO, tối đa 128 item mỗi conversation; chỉ native proof mới `accepted`; draft chưa xác nhận có thể thành next Send sau EOF.
6. `package/chat-workspace/internal/session/src/session.public.ts`: native `enqueue_user_message` trả `queued/duplicate`; `user_message_request_accepted` là inclusion proof.
7. `package/chat-workspace/src/backend/intervention_proof.ts`: chỉ commit user row qua Session RAM/event lane theo native inclusion proof, không giả mạo confirmation.
8. `package/chat-workspace/src/runtime.public.ts`: scheduler lane `database`/`stream`/`control` tách riêng.
9. `package/chat-workspace/tests/intervention-queue.test.ts`, `queued-next-send.test.ts` và `queued-next-send-host.test.ts`: các bài thử hiện có về identity, confirmation, native proof và EOF→next Send.

**Kết luận:** Gateway Queue **chỉ kiểm soát admission và thứ tự chuyển giao** của request mở Session và tin nhắn nhắn chen. **Pause/Stop là API control riêng, cũng phải qua Gateway và đúng Session owner**, nhưng không đợi sau queue Session Start/Intervention. Gateway không được bỏ qua backend `send`/`queue_draft`/`confirm_draft`/native proof hoặc tự xác nhận `paused/stopped`; trạng thái cuối do Backend gửi qua Gateway về UI.
