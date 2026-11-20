# Mô hình kiến trúc Server thống nhất cho Harness

> **Trạng thái: quyết định kiến trúc dự kiến cho Server tương lai, không phải mô tả tính năng đã triển khai.**
>
> Phạm vi: một **Gateway Server công khai** dùng chung cho Desktop, Web PC và Mobile, đứng trước **pool Chat Workspace Backend riêng tư**, trước mắt có thể cùng máy. Không xây lại Session/Request Engine hay tạo Backend nghiệp vụ độc lập cho từng client.

## 1. Mục tiêu

- **Đích triển khai server duy nhất ở thư mục gốc `D:\homegrowh_harness\server`:** Khi hoàn thiện, `server/` là nơi đặt composition root, entrypoint, cấu hình khởi chạy và tiến trình phục vụ của **Gateway công khai + pool Backend nội bộ**. `server/src` chứa mã lắp ghép/chạy server, `server/tests` chứa kiểm thử tích hợp; tái sử dụng các `lib/` và `package/` hiện có qua public API thay vì sao chép hoặc viết lại chúng. Đây là **mục tiêu chuyển dịch kiến trúc**, chưa phải trạng thái production hiện tại.
- **Tất cả `host/*` sẽ là client mỏng:** Desktop/Web PC/Mobile chỉ sở hữu UI, navigation, composer, tương tác thiết bị và trạng thái hiển thị/cache cục bộ cần thiết. Mọi Send, nhắn chen, sửa, Pause/Stop, lịch sử có thẩm quyền và stream đều đi qua **Gateway trong `server/`**. Host **không** tự sở hữu Gateway, Backend Session Runtime, scheduling/cân tải, định danh user có thẩm quyền hay DB hội thoại. Không duy trì nhiều bản triển khai server riêng trong từng host.
- **Chuyển dịch từng lát cắt, không phá tương thích:** `package/harness-gateway` tiếp tục là package composition có thể kiểm thử riêng; sau này `server/` sẽ gọi nó và các package Chat Workspace hiện có. Chỉ bỏ đường backend nhúng trong host sau khi đường Gateway tương ứng đã chạy và kiểm thử thực; tránh di chuyển ồ ạt mã chưa ổn định.
- **Một nguồn sự thật trên mỗi user/hội thoại:** Mỗi user có không gian DB riêng; Gateway sở hữu xác thực, phân quyền, kết nối realtime và **bảng định tuyến Session/hội thoại đang hoạt động → backend**. User không bị gán backend cố định; backend đã nhận request thì sở hữu toàn bộ Session đến lúc hoàn tất, không nhân bản timeline/Session.
- **Giới hạn số user ngay từ V1:** Mỗi backend đọc `capacity.max_users` từ TOML riêng, giới hạn số user khác nhau đang có công việc/lease hoạt động đồng thời. Tăng giới hạn sau này bằng sửa cấu hình (áp dụng qua khởi động có chủ đích), không cần thay kiến trúc. Xem [backend.example.toml](backend.example.toml) và [LOAD_BALANCING.md](LOAD_BALANCING.md).
- **User storage root cấu hình bằng TOML:** Đề xuất `configs/users.toml` chứa `storage.users_root`; DB dùng locator tương đối `user_id/db/<repo>/<conversation-id>/conversation.db`, không hard-code absolute path theo hội thoại. Backend chỉ dựng đường dẫn tuyệt đối tại nội bộ khi truy cập file. Xem [USER_CONVERSATION_STORAGE.md](USER_CONVERSATION_STORAGE.md).
- **Một user, nhiều client:** Desktop, Web PC và Mobile có thể đăng nhập đồng thời, theo dõi cùng hội thoại và nhận cùng tiến trình xử lý/stream AI.
- **Không xử lý lặp:** Một yêu cầu Send được server tiếp nhận và thực thi đúng một luồng nghiệp vụ; nhiều client là các subscriber, không phải nhiều Session AI riêng cho cùng Send.
- **Tách UI khỏi backend:** Client giữ trạng thái hiển thị, composer, navigation và cache tạm; không tự làm chủ Session, DB hay vòng đời xử lý.
- **Tận dụng hệ thống có sẵn:** Ưu tiên Chat Workspace Backend, Session Runtime và các SDK/hợp đồng HTTP/SSE đang tồn tại. Gateway là lớp trung gian để chuẩn hóa auth/transport/sync, **không** viết lại logic chat từ đầu.
- **Ẩn Backend nghiệp vụ:** Chat Workspace chỉ lắng nghe trên giao tiếp nội bộ máy và không được công khai endpoint cho LAN/Internet. Gateway là điểm truy cập client duy nhất.

## 2. Các mô hình được chọn

| Mô hình | Quyết định sử dụng | Trách nhiệm |
| --- | --- | --- |
| **API Gateway / BFF (lớp trung gian)** | Một điểm vào cho tất cả client; chỉ chuyển lệnh đã đạt điều kiện tới Backend nội bộ | Bảo vệ, định tuyến, chuẩn hóa public JSON API, SSE relay/fan-out |
| **Gateway-owned Queue + Priority Transport (V1)** | Xếp hàng request **đầu Session** và **nhắn chen** trước handoff; ưu tiên đồng thời chiều request **và chiều receipt/event relay** từ Backend về UI | **P0 Stop > P1 nhắn chen > P2 Pause > P3 Start** trên cả 4 hop, nhưng không vượt sequence/causal order; không thực thi Send hay tự confirm |
| **Load Balancer + Backend Pool** | Chọn backend khả dụng/còn slot `max_users` cho **request tạo Session mới**; giữ Session đã nhận tại cùng backend cho đến finalization, không gán backend vĩnh viễn cho user | Health/load monitoring, atomic admission, session affinity, backend registry |
| **OAuth 2.0 + OpenID Connect (OIDC)** | Đăng nhập/ủy quyền người dùng; dùng Authorization Code + PKCE cho client public khi phù hợp | Xác minh danh tính và thiết lập phiên của client |
| **Hybrid Stateful–Stateless Authentication** | Access Token ngắn hạn được kiểm tra stateless; Refresh Token và phiên thiết bị được quản lý stateful | Xác thực nhanh nhưng vẫn gia hạn/thu hồi được phiên |
| **REST-style HTTP JSON API** | Request/command nghiệp vụ qua HTTP, JSON body với schema rõ ràng | Nhận lệnh, định tuyến và trả receipt/result |
| **Realtime Server-to-Client Events** | **SSE** cho stream AI và phát thay đổi tới client đang đăng ký | Đồng bộ live mà không cần dựng WebSocket song song nếu chưa có nhu cầu hai chiều liên tục |
| **Synchronization Engine** | Fan-out sự kiện theo `user_id` / `conversation_id`; resync sau mất kết nối | Các client quan sát cùng trạng thái có thẩm quyền |
| **Sequence + Request Body + Exact Event Replay (V1)** | **Áp dụng cả 4 chiều** App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App; mỗi sender đánh sequence/lưu body, mỗi receiver kiểm mismatch và ACK cursor | Giữ thứ tự trên từng hop, phát lại event/bản ghi có thẩm quyền bị thiếu; request side effect phải reconcile, không thực thi lại mù; fallback snapshot khi log thiếu |
| **Per-Device Session Management** | Mỗi thiết bị/phiên đăng nhập có Refresh Token, trạng thái và khả năng thu hồi riêng | Đăng xuất một thiết bị không bắt buộc đăng xuất tất cả |
| **Local Identity + Device Pairing** | Tạo `user_id` chủ sở hữu cục bộ ngay từ lần thiết lập đầu; ghép nối các client bằng mã/QR được chấp thuận | Có định danh user mà không phải bắt buộc đăng ký tài khoản mạng |
| **Shared Authoritative State** | Một backend chủ sở hữu và một nguồn dữ liệu authoritative | Không cần DB nghiệp vụ riêng cho từng client |
| **Per-User Conversation Database** | Mỗi `user_id` có không gian lưu trữ hội thoại riêng; mục tiêu có thể là một file DB/user | Cô lập hội thoại, truy cập, sao lưu, chuyển giao dữ liệu theo user |

**Phân biệt:** OAuth 2.0 là framework ủy quyền; OIDC bổ sung định danh/đăng nhập. JSON body là dạng dữ liệu API, không phải giao thức xác thực. Kiểm tra JWT stateless chỉ đúng khi Access Token thực sự là JWT có thể xác minh nội bộ; opaque access token phải được tra cứu/introspect.

## 3. Sơ đồ logic: Gateway công khai, pool Chat Workspace nội bộ

```text
 Desktop                  Web PC                  Mobile
    |                        |                       |
    +------------------------+-----------------------+
                             |
                   HTTPS: JSON API + SSE
                             |
              +--------------v----------------+
              |   API GATEWAY (public edge)   |
              | - OAuth/OIDC / Auth Middleware|
              | - Access JWT / Refresh Store  |
              | - Device Session Management   |
              | - JSON parse / validation     |
              | - Permission / rate limit     |
              | - Request routing / proxy     |
              | - Start/Intervention Queue    |
              | - Load / Session routing      |
              | - SSE fan-out / resync gateway|
              +--------------+----------------+
                             |
                  BACKEND REGISTRY / SCHEDULER
             Health + Max Users + Session Affinity
                             |
                 +-----------+------------+
                 |           |            |
                 v           v            v
              Backend A   Backend B    Backend C
              (private)   (private)    (private)
                 |           |            |
              Request / Session Engine hien co
                             |
                 Per-User Conversation DBs

 Backends --> su kien SSE noi bo --> Gateway
 Gateway --> fan-out / reconnect / resync --> Clients
```

**Quyết định topology:** Gateway và Chat Workspace là các **vai trò riêng**; Gateway có thể điều phối nhiều Backend cùng máy hoặc nhiều máy qua mạng riêng. Gateway có Auth Store, Backend Registry, Session Owner Registry và kiểm soát slot `max_users`; mỗi Session được nhận bởi **một backend duy nhất từ đầu đến cuối**, không pin user cố định. Dữ liệu user vẫn có namespace riêng; không cho phép hai backend ghi xung đột vào cùng DB khi chưa có khóa/lease/điều phối an toàn. Chi tiết: [LOAD_BALANCING.md](LOAD_BALANCING.md) và [USER_CONVERSATION_STORAGE.md](USER_CONVERSATION_STORAGE.md).

### 3.1. Giao tiếp private giữa Gateway và Chat Workspace

- Khi Gateway và Backend cùng máy: Chat Workspace bind **chỉ vào loopback** (`127.0.0.1`, không phải `0.0.0.0`) hoặc dùng **Windows named pipe / Unix domain socket**. Nếu backend ở máy khác, dùng mạng riêng và xác thực dịch vụ hai chiều/TLS phù hợp; tuyệt đối không expose backend lên Internet.
- Gateway gọi Chat Workspace bằng protocol/API nội bộ đang có, ưu tiên giữ nguyên `POST /api` và SSE `/events`, chỉ viết adapter/proxy tại Gateway.
- Chỉ chấp nhận lệnh đã xác thực và được phân quyền; Gateway truyền identity context đáng tin cậy của `user_id`/`device_session_id` và correlation ID qua contract nội bộ. Chat Workspace **không** được tin header định danh do client ngoài tự tạo; Gateway xóa/ghi đè các header bảo mật này.
- **Loopback không tự động là chứng thực:** giới hạn quyền truy cập socket/pipe hoặc áp dụng service-to-service credential nội bộ, nhất là khi máy có nhiều tiến trình không tin cậy. Không dùng Access/Refresh Token của client để giả làm quyền hệ thống nội bộ.
- Gateway phải kiểm soát vòng đời kết nối stream: giữ kết nối SSE, relay tín hiệu đóng/error, áp backpressure/giới hạn tài nguyên và khôi phục; mất kết nối của một client **không** tự cancel AI Session.
- Trên Windows cùng máy, có thể dùng loopback HTTP để thay đổi tối thiểu trước; named pipe có ACL là lựa chọn tăng cường cách ly. Lựa chọn cuối cần đối chiếu khả năng thực tế của transport hiện có.

## 4. Xác thực lai: Access Token stateless + Refresh Token stateful

### 4.1. Đăng nhập

**Giai đoạn chưa có hệ thống tài khoản:** Gateway khởi tạo `user_id` chủ sở hữu cục bộ bền vững khi thiết lập lần đầu; Mobile/Web được ghép nối bằng mã/QR ngắn hạn, dùng một lần và cần xác nhận tại thiết bị chủ. Sau ghép nối, Gateway tạo phiên riêng cho mỗi thiết bị và cấp Access/Refresh Token để gọi API của Harness. Không cần người dùng tạo email/mật khẩu. `user_id` này cũng là khóa định danh cho kho DB hội thoại riêng.

**Khi bổ sung đăng nhập ngoài:** Client thực hiện OIDC Authorization Code Flow với PKCE (nếu dùng Identity Provider). Gateway xác minh danh tính và **liên kết với `user_id` nội bộ đã có**, tránh làm mất lịch sử user. Server tạo **device/auth session**, cấp token riêng cho **API của Harness** và lưu trạng thái Refresh Token/phiên thiết bị trong **Auth Session Store**, ưu tiên chỉ lưu hash của Refresh Token.

Token do bên cung cấp OAuth cấp để gọi API bên đó **không tự động** là token đăng nhập vào API Harness. Cần phân định token của nhà cung cấp và token phiên của Server Harness. Credential truy cập model/provider là một phạm vi khác với xác thực user/client. **Mã ghép nối không phải Refresh Token** và không được dùng như bearer credential lâu dài.

### 4.2. Request thông thường — stateless

```http
POST /api/chat/send
Authorization: Bearer <access_token>
Content-Type: application/json
```

```json
{
  "conversation_id": "abc123",
  "vendor_id": "openai",
  "message": "Xin chào",
  "request_id": "client-generated-unique-id"
}
```

- Auth Middleware **tại Gateway** xác thực chữ ký JWT, thuật toán cho phép, `iss`, `aud`, `exp` và quyền/scope liên quan; lấy `user_id` từ token đã xác thực, **không tin `user_id` client tự gửi trong JSON**.
- Gateway kiểm tra quyền user trên tài nguyên (ví dụ quyền truy cập `conversation_id`) bằng thông tin đáng tin cậy từ backend hoặc một API kiểm tra quyền. **Không** chỉ xác thực token rồi chuyển tiếp mọi lệnh; Backend vẫn bảo toàn ràng buộc quyền sở hữu dữ liệu và bảo vệ các lệnh nhạy cảm theo contract nội bộ. Với Session đang chạy, tra **Session owner** để route mọi lệnh liên quan đúng backend ban đầu.
- Request Router/Controller tại Gateway parse/validate JSON body. Với request tạo Session mới đã xác minh không xung đột owner/DB lease, chọn backend ít tải còn slot `max_users`, giữ reservation và định tuyến cố định cho Session từ admission đến finalization; request trong Session đang chạy không được cân tải lại. Chat Workspace tạo receipt như hiện tại; `request_id`/idempotency key phải có hiệu lực tại tầng sở hữu Send để retry không tạo thực thi trùng.
- Ví dụ trên minh họa cấu trúc; **không xác nhận đây là endpoint/schema production hiện tại**. API mới phải tương thích hoặc được phiên bản hóa rõ với hợp đồng hiện có.

### 4.3. Làm mới token — stateful

```text
Client -- refresh token --> Auth Endpoint
Server -- kiểm tra session và token hiện hành --> Auth Session Store
Server -- rotate, vô hiệu hóa token cũ --> Access Token + Refresh Token mới
```

- Mỗi refresh phải kiểm tra token và phiên còn hiệu lực, sau đó **Refresh Token Rotation** theo cách nguyên tử; nhận lại token cũ có thể được xem là dấu hiệu reuse và xử lý theo chính sách an toàn.
- Thời hạn token cần được cấu hình theo threat model; ví dụ Access Token 10–15 phút, Refresh Token dài hơn, **không phải giá trị cố định bắt buộc**.
- Thu hồi Refresh Token/session không mặc nhiên thu hồi tức thì JWT Access Token đã phát hành. Nếu cần logout ngay lập tức, phải thiết kế thêm denylist, token/session version check hoặc cơ chế khác, chấp nhận chi phí stateful cho việc đó.
- OAuth 2.0 token endpoint chuẩn thường nhận `application/x-www-form-urlencoded`; một `POST /auth/refresh` nhận JSON là **API riêng của Harness nếu lựa chọn triển khai**, không gọi nó là token endpoint OAuth chuẩn.
- Web browser ưu tiên cookie `HttpOnly`, `Secure`, `SameSite` phù hợp cho Refresh Token, kèm kiểm soát CSRF nếu dùng cookie; Native client lưu secret bằng kho an toàn hệ điều hành. Không đặt Refresh Token vào localStorage hoặc log.

## 5. Nhiều client cùng một user

```text
user_id = U
  |- device_session_id = desktop_1  -> Access/Refresh token riêng
  |- device_session_id = web_1      -> Access/Refresh token riêng
  `- device_session_id = mobile_1   -> Access/Refresh token riêng

Mọi client được ủy quyền -> cùng các tài nguyên hội thoại của U
```

- Mỗi thiết bị có phiên đăng nhập độc lập, nhưng truy cập cùng dữ liệu qua `user_id` và quyền tài nguyên.
- Đăng xuất/thu hồi trên Mobile không phải xóa phiên Desktop và Web PC.
- **Device Session** (phiên đăng nhập) không đồng nhất với **AI/Conversation Session** (phiên thực thi của Request Engine). Đóng tab, đổi view hoặc ngắt SSE không đồng nghĩa hủy AI Session đang chạy.
- Một Send được server quản lý duy nhất; các client có thể subscribe cùng hội thoại, kể cả khi client gửi lệnh đã ngắt kết nối.
- Cùng một `user_id` thì các client truy cập **cùng DB hội thoại của user**; user khác có DB/ngữ cảnh lưu trữ riêng. Token của thiết bị không bao giờ quyết định đường dẫn DB trực tiếp.

## 6. JSON API và xử lý request

Luồng tiêu chuẩn:

```text
Client HTTPS -> Gateway: Router -> Auth -> Authorization -> JSON Validation
             -> Gateway Queue (session_start | intervention)
             -> Session Owner Routing / Least-Load Scheduler
             -> Internal Proxy / Adapter
             -> Chat Workspace: normal send OR queue_draft/confirm_draft
             -> Backend/Native queues -> Session event/DB/Receipt
Client Pause/Stop -> Gateway: Auth + control lane + Session owner routing
             -> Chat Workspace: pause({conversationId,sendId}) / cancel({conversationId})
             -> Backend activity/status/finalization -> Gateway -> User UI
Chat Workspace events -> Gateway: SSE Relay / Fan-out -> Clients
```

- Request dùng HTTP/JSON; các API có side effect cần request ID và semantics chống lặp.
- **V1 bắt buộc sequence + body API request trên cả bốn chiều:** App → Gateway, Gateway → Backend, Backend → Gateway và Gateway → App đều có sequence/scope/epoch/message ID/body hash, ACK/cursor và quy tắc phát hiện mismatch như nhau nhưng **đánh số độc lập theo từng hop**. Mỗi bên nhận tự kiểm prefix liên tiếp rồi trả `last_applied_sequence` cho bên gửi để lấy đúng phần thiếu; với request có side effect chỉ đối chiếu receipt, không chạy lại lệnh mù. Chi tiết và ma trận edge case: [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md).
- **Gateway Queue có owner riêng** cho request đầu Session và request nhắn chen, **bao gồm request sửa draft từ user**. Mỗi lần sửa là **một request mới đi qua Gateway**, không phải Send/AI Session mới. Gateway cho qua **không đồng nghĩa backend gửi thẳng vào model**: đầu Session đi qua `send`; nhắn chen đi qua `queue_draft`, sửa qua `edit_draft`, xác nhận qua `confirm_draft` và native inclusion proof. **Chỉ sau khi backend chấp nhận và áp dụng sửa, Gateway mới định tuyến kết quả/sự kiện đến UI của user; UI mới được cập nhật draft**, không optimistic sửa trước backend. Chi tiết: [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md).
- **Ưu tiên bắt buộc CẢ 4 hop, hai chiều:** **Stop (P0) > nhắn chen (P1) > Pause (P2) > bắt đầu Session mới (P3)**, áp dụng **User → Gateway → Backend** và **Backend → Gateway → User**, gồm receipt, lỗi và event trạng thái do backend phát. Backend phải có cơ chế ưu tiên *vận chuyển* event đã sẵn sàng tới Gateway; Gateway ưu tiên relay/fan-out tới UI, không chỉ ưu tiên handoff request. Việc vượt backlog khác mức ưu tiên phải dùng các lane/stream có sequence riêng và giữ causal order; **không bao giờ bỏ qua event đang thiếu trong cùng stream**. Gateway không tự tạo event `paused/stopped`; UI cập nhật sau backend authoritative và kiểm cursor. Chi tiết [GATEWAY_QUEUE.md](GATEWAY_QUEUE.md) và [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md).
- Response/receipt xác nhận server **đã tiếp nhận** request; không được nhầm với chứng cứ native Session đã hoàn thành hoặc kết quả đã ghi DB.
- Dữ liệu nghiệp vụ và trạng thái cuối cùng do **Chat Workspace** sở hữu; Gateway không tự suy diễn `completed` hoặc giữ một timeline thứ hai. UI chỉ optimistic với những thao tác khác nếu hợp đồng cho phép; **riêng thao tác sửa draft phải chờ backend chấp nhận, Gateway chuyển kết quả đến UI, rồi UI mới cập nhật**.
- **Riêng trạng thái Pause/Stop:** có thể có trạng thái *nút đang gửi/đang chờ kết quả* tại UI, nhưng không biến thành `paused`/`stopped` theo suy đoán. Backend có thể phát `pausing` trước khi Native xác nhận; `paused` và finalization của Stop chỉ dựa vào trạng thái backend authoritative được Gateway chuyển theo thứ tự. Mất ACK phải đối chiếu request/status, không gửi lại lệnh bừa bãi.
- Áp dụng xác thực, quyền sở hữu, giới hạn kích thước body, validation, rate limiting phù hợp và audit không chứa bí mật.
- Hợp đồng API phải nhất quán cho ba client; không nhúng logic khác nhau theo kiểu client vào core request processing.

## 7. Sync Engine, SSE và Resync

1. Client mở SSE **tới Gateway** với Access Token hoặc phương thức xác thực an toàn tương đương và subscribe phạm vi được phép.
2. Gateway nhận stream/event **nội bộ** từ Chat Workspace, lọc theo quyền truy cập và fan-out tới các kết nối liên quan theo `user_id`, `conversation_id` và `view_id` khi cần.
3. Tất cả client reconcile row/status theo stable ID; không để sự kiện cũ hoặc snapshot cũ ghi đè dữ liệu mới.
4. Sau mất mạng, đổi view hoặc phát hiện không nhất quán, client gọi **resync qua Gateway**; khi Session còn hoạt động, Gateway tra **owner của Session** và chuyển đến đúng backend đã nhận; khi Session hoàn tất, truy vấn từ kho lưu bền vững có thẩm quyền. Subscription live tiếp tục nhận cập nhật.
5. **Bắt buộc V1:** cả 4 chiều **App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App** phải kiểm sequence/epoch/body/mismatch; sender ghi body và receipt trước khi gửi, receiver trả ACK/cursor đã áp dụng liên tiếp. **Backend → Gateway cũng phải có `backend_event_sequence` và replay log riêng**, không chỉ Gateway → App. Nhận `n+2` khi mới áp dụng `n` thì giữ lại, đọc `n+1` từ đúng sender của hop đó rồi mới áp dụng; nếu log hết hạn thì báo lỗi và resync có watermark. Xem ma trận [GATEWAY_SEQUENCE_REPLAY.md](GATEWAY_SEQUENCE_REPLAY.md).

**Giới hạn code hiện tại:** `docs/CHAT_WORKSPACE_RENDERER_BACKEND.md` quy định HTTP POST `/api`, SSE `/events`, active Session RAM và Row RAM/DB; **SSE hiện chưa có event sequence/replay log/ACK liên tiếp theo client**. Cần xây mới Gateway sequence/replay cho V1; snapshot resync tiếp tục dùng khi replay không sẵn có.

**Event Log + sequence_id + JSON cursor là quyết định bắt buộc cho V1 trên cả bốn chiều**, không còn là tính năng tùy chọn; phải giữ body và định nghĩa retention để có thể relay chính xác. **Ma trận edge case mục 4 của GATEWAY_SEQUENCE_REPLAY.md là tiêu chí nghiệm thu chung cho từng hop**, bao gồm gap, duplicate, mismatch, timeout/mất ACK, epoch/owner sai, replay quá hạn và fail-fast. Không được tuyên bố exact replay khi event đã mất khỏi log; khi đó báo lỗi và dùng snapshot/epoch handshake. Với nhiều backend dưới **một Gateway** chưa bắt buộc dùng message broker: Gateway subscribe/relay đúng owner. Khi có **nhiều Gateway instance**, phải chia sẻ/nhất quán owner registry, sequence allocation, replay log và điều phối sự kiện qua backplane/message broker khi cần.

## 8. Ranh giới và bất biến tích hợp

- Gateway dùng chung quản lý public API, xác thực, device sessions và sync; Chat Workspace xử lý request nghiệp vụ/AI Sessions. **Navigation, composer và lựa chọn model hiển thị** thuộc client/SDK; Backend chỉ validate và thực thi cấu hình request hợp lệ. Không tự suy diễn Gateway sở hữu catalog UI.
- Gateway sở hữu **queue admission/handoff** của request đầu Session và tin nhắn nhắn chen; backend sở hữu **InterventionQueue, Native mailbox, scheduler lane và persistence queue** của nó. Không hợp nhất hai tầng; không tự chuyển nội dung chen thẳng sang `send` hay model khi Gateway vừa nhả queue.
- Backend Chat Workspace là lõi quản lý sự kiện và gọi model/Session; **không ghép trách nhiệm extension/plugin UI vào lõi server**. Host extension/plugin là ranh giới tích hợp riêng nếu cần.
- Không xây ba backend riêng cho Desktop/Web/Mobile; không tạo database/timeline thứ hai chỉ để hỗ trợ remote.
- **Một Session chỉ thuộc một Chat Workspace Backend từ admission đến finalization**; client gọi **Gateway API** chung, không đi đường tắt tới Chat Workspace, DB, worker hoặc native runtime. User không gắn backend cố định, nhưng mọi command/event của Session đang chạy phải quay về owner ban đầu; không cho phép DB writers xung đột.
- Không thay quy tắc source-boundary và hợp đồng vòng đời/HHError hiện hành chỉ vì đổi topology triển khai.
- Truy cập LAN/remote phải đi qua Gateway có auth, kiểm tra quyền và TLS phù hợp; không coi việc ở cùng mạng LAN là danh tính. Không expose cổng Chat Workspace ra mạng.

## 9. Chính sách bản đầu: fail-fast, không tự khôi phục tiến trình

**Quyết định cho V1:** Nếu một **Chat Workspace Backend chết** hoặc **Gateway chết**, hệ thống **fail-fast**: phát hiện lỗi, dừng xử lý đường đi bị ảnh hưởng, hiển thị lỗi rõ ràng. **Không tự restart tiến trình, không tự khôi phục/failover, không âm thầm chuyển user sang backend khác, không tự replay/resubmit Send**. Chỉ khôi phục sau thao tác khởi động lại/kiểm tra có chủ đích của người vận hành hoặc người dùng; không có background watchdog tự chữa lỗi trong bản đầu.

| Sự cố | Hành vi bắt buộc của V1 |
| --- | --- |
| Backend chết / không còn healthy | Gateway đánh dấu backend unavailable; trả lỗi có cấu trúc (ví dụ HTTP 503 + `HHError` với `source`, `operation`, `type`, `message`, `causes` đã lọc bí mật) cho các Session liên quan; đóng/đánh dấu stream bị mất; giữ record Session owner chưa đối chiếu và DB, **không** tự chọn backend thay thế cho Session đó hay tự gửi lại Send |
| Gateway chết / không còn truy cập được | Desktop/Web PC/Mobile hiển thị lỗi kết nối Gateway rõ ràng, trạng thái mất kết nối; **không** âm thầm kết nối thẳng Backend, không tự restart Gateway hoặc tự phục hồi phiên; các thao tác đang chờ phải có kết quả lỗi/thông báo trạng thái không xác định, không treo vô hạn |
| Send đang chạy lúc tiến trình chết | **Không tuyên bố thành công hoặc thất bại nghiệp vụ nếu chưa có chứng cứ**. Hiển thị “kết quả yêu cầu chưa xác định” khi mất ACK/stream; giữ `send_id` để đối chiếu sau khi được khởi động lại thủ công; tuyệt đối không tự thực thi lại |
| Người dùng khởi động lại thủ công | Chỉ sau khi dịch vụ sẵn sàng mới cho kết nối lại và thực hiện `bootstrap/resync` để đọc trạng thái có thẩm quyền từ DB. Đây là bước kiểm tra thủ công sau lỗi, **không phải cơ chế tự khôi phục** |

Yêu cầu quan sát được: thông báo nêu **thành phần lỗi (Gateway/Backend)**, mã lỗi/phạm vi user hoặc request liên quan, và hành động tiếp theo (“khởi động lại dịch vụ/kiểm tra log”). Không lộ token, secret, DB path nội bộ hay dữ liệu nhạy cảm. Có giới hạn thời gian hợp lý để phát hiện, không spinner vô hạn. Không biến lỗi mất kết nối thành ACK hoặc “Session completed”.

**Phạm vi:** Quy định này áp dụng riêng cho **tiến trình chết / backend unavailable / Gateway unavailable**. SSE resync khi mất gói tạm thời trong một dịch vụ vẫn sống là cơ chế đồng bộ dữ liệu, không phải process recovery; V1 không được dùng SSE reconnect để che giấu sự cố chết dịch vụ. Các ý tưởng tự restart, HA, failover, owner handoff và recovery tự động thuộc phiên bản sau, phải có kiểm thử riêng trước khi bật.

## 10. Phạm vi triển khai sau này

1. Dựng Gateway làm public edge và chặn truy cập trực tiếp tới Chat Workspace; ưu tiên proxy/adapt sang hợp đồng HTTP/SSE nội bộ đã có.
2. Bổ sung OIDC/auth session và token lifecycle (bao gồm rotation, logout, revoke).
3. Gắn Auth Middleware và resource authorization vào Gateway; xác lập identity contract đáng tin cậy qua IPC nội bộ và phân biệt user/device với AI Session.
4. Chuẩn hóa relay/fan-out SSE tại Gateway theo user/conversation, khôi phục bằng resync ở Chat Workspace và chống trùng Send tại Backend.
5. Tích hợp Desktop, Web PC và Mobile qua SDK/transport chung; kiểm thử đồng thời, reconnect, logout từng thiết bị và sự kiện đến sai thứ tự.
6. Bổ sung Backend Registry, health/load metrics, `max_users` theo từng backend, capacity scheduler và mapping `(user_id, conversation_id, session_id) -> backend_id` trong vòng đời Session; với V1 kiểm thử **fail-fast** khi backend chết, trả lỗi rõ ràng và không tự failover/restart.
7. Tách conversation storage theo `user_id`, bảo toàn dữ liệu cũ, định tuyến riêng database của từng user và kiểm thử cô lập đọc/ghi/backup/restore; lộ trình ít sửa vs. một DB vật lý/user nằm ở [USER_CONVERSATION_STORAGE.md](USER_CONVERSATION_STORAGE.md).

**Kết luận:** Kiến trúc lựa chọn là **Public API Gateway (OAuth 2.0/OIDC + Hybrid Stateless Access Token/Stateful Refresh Token + HTTP JSON API + Per-Device Sessions + SSE Sync/Resync + Load Balancer) → Private Chat Workspace Backend Pool (configurable max concurrent users + Session Affinity + Per-User Conversation Storage)**. Gateway chọn backend cho Session mới nếu còn slot, giữ đúng backend từ khi Session được nhận tới lúc hoàn tất; **user không phải cố định với một backend**. Chat Workspace không trực tiếp quản lý đăng nhập/refresh token hay mở API ra Internet.

**Tài liệu liên quan:** [`GATEWAY_SEQUENCE_REPLAY.md`](GATEWAY_SEQUENCE_REPLAY.md), [`GATEWAY_QUEUE.md`](GATEWAY_QUEUE.md), [`LOAD_BALANCING.md`](LOAD_BALANCING.md), [`USER_CONVERSATION_STORAGE.md`](USER_CONVERSATION_STORAGE.md), [`../CHAT_WORKSPACE_RENDERER_BACKEND.md`](../CHAT_WORKSPACE_RENDERER_BACKEND.md), [`../CHAT_CLIENT_SDK_INTEGRATION.md`](../CHAT_CLIENT_SDK_INTEGRATION.md), [`../HISTORY_PAGINATION.md`](../HISTORY_PAGINATION.md).
