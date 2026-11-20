# DB hội thoại riêng theo User (Per-User Conversation Storage)

> **Thiết kế dự kiến — chưa triển khai.** Mỗi người dùng có kho hội thoại độc lập, được sử dụng chung bởi mọi Desktop/Web PC/Mobile đăng nhập cùng user. Gateway xử lý danh tính và định tuyến; Chat Workspace Backend giữ toàn bộ lưu trữ hội thoại có thẩm quyền.

## 1. Yêu cầu đã chốt

- Mỗi `user_id` có **database/kho hội thoại riêng**, không được đọc/ghi chéo sang user khác.
- Mọi thiết bị của cùng user dùng chung kho, không phát sinh DB theo thiết bị.
- Gateway chỉ giữ danh tính, quyền, đăng nhập, Registry/route metadata; **không sở hữu và không truy cập trực tiếp nội dung DB hội thoại**.
- Backend của user tiếp tục quản lý catalog, timeline, paging, native Session, tool events và database như hiện tại.
- Định tuyến multi-backend theo **Session affinity, không gán backend cố định theo user**: Gateway có thể chọn backend khác cho request tạo Session mới, nhưng một Session đã nhận phải ở nguyên backend ban đầu cho tới lúc kết thúc và lưu bền vững. Backend có `capacity.max_users` cấu hình số user khác nhau đang hoạt động đồng thời; xem [LOAD_BALANCING.md](LOAD_BALANCING.md).
- ID user độc lập, ổn định, phát hành từ Local Identity (khởi tạo owner ban đầu) hoặc gắn tài khoản OIDC sau này; không lấy email, token hoặc chuỗi đường dẫn do client nhập làm khóa filesystem.
- **Một TOML riêng cấu hình thư mục gốc chứa tất cả user**; đường dẫn DB được lưu và định danh **tương đối từ thư mục gốc này**, không ghi cứng đường dẫn tuyệt đối của từng hội thoại.

## 2. User root qua TOML và đường dẫn DB tương đối

**Quy ước cần triển khai:** Thêm `configs/users.toml` làm cấu hình duy nhất xác định root vật lý chứa dữ liệu user (xem [`users.example.toml`](users.example.toml)). Ví dụ:

```toml
[storage]
users_root = "D:/Harness/user"
```

`users_root` là **đường dẫn gốc duy nhất được phép cấu hình theo máy**. Nó có thể là đường dẫn tuyệt đối, vì máy cần biết nơi lưu dữ liệu; phần **đường dẫn tới DB của từng user/hội thoại không lưu tuyệt đối**.

```text
user/                          <- users_root (ví dụ D:/Harness/user)
  user1/                       <- user_id đã xác thực
    db/
      <repo>/                  <- mã/khóa repository ổn định, không phải đường dẫn repo tuyệt đối
        <conversation-id>/
          conversation.db
          repo.json
  user2/
    db/
      <repo>/
        <conversation-id>/
          conversation.db
          repo.json
```

**Đường dẫn lưu/tra cứu tương đối:** `user1/db/<repo>/<conversation-id>/conversation.db`. Khi mở file, thành phần lưu trữ nội bộ mới nối `users_root` với đường dẫn tương đối được xác thực:

```text
users_root (từ TOML) + user_id + "db" + repo_key + conversation_id + "conversation.db"
```

- `user_id` do hệ thống xác thực cung cấp, `repo_key` và `conversation_id` phải có dạng định danh an toàn; tuyệt đối không nối trực tiếp chuỗi đường dẫn do client gửi lên. Kiểm tra segment, traversal, symlink và bảo đảm đường dẫn thực vẫn nằm trong `users_root/<user_id>/db` được cấp quyền.
- Catalog/owner registry chỉ cần giữ các **ID và locator tương đối** (`user_id`, `repo_key`, `conversation_id`, tên file DB nếu khác mặc định); không lưu đường dẫn DB tuyệt đối. Đường dẫn tuyệt đối chỉ được dựng **trong lúc thao tác file tại server**, không đưa vào public API hoặc token.
- Khi chuyển máy hoặc đổi ổ đĩa, chỉ đổi `users_root` trong TOML, giữ nguyên cấu trúc `user1/db/...` và các locator tương đối. Nếu chuyển dữ liệu thật, phải chuyển đầy đủ thư mục, metadata và backup trước khi đổi cấu hình.
- Thư mục root là đường dẫn lưu **DB của user**; đường dẫn repository làm việc (có thể tuyệt đối) là thuộc tính khác, không bị ép đổi thành đường dẫn DB tương đối.
- Gateway xác thực và định tuyến theo `user_id`, còn backend owner/Supervisor nhận root từ cấu hình tin cậy và tự dựng `databaseRoot = users_root/<user_id>/db`; không nhận `users_root`, `databaseRoot` hoặc DB path từ JSON body client.

**Tương thích với code hiện tại:** `package/chat-workspace/src/backend/config.ts` hiện lấy `databaseRoot` trực tiếp hoặc từ `configs/conversation.toml` (`storage.conversation_db_directory`) và dùng đường dẫn tuyệt đối nội bộ. `configs/users.toml` là **contract dự kiến**, chưa được code production đọc tự động. Khi triển khai, lớp cấu hình/launcher mới sẽ giải root theo user rồi truyền `databaseRoot` đã dựng cho backend; logic Session/DB hiện có không cần tự phát hiện root.

## 3. Hai mức tổ chức vật lý và tác động tới code

**Mục tiêu dữ liệu:** database conversation theo từng user. Phải phân biệt tách biệt **logical storage namespace** với yêu cầu **đúng một file DB vật lý/user**.

### A. Bước đầu, thay đổi ít — root riêng theo user (ưu tiên khi tái sử dụng backend hiện có)

```text
<users_root>/
  user1/
    db/
      <repo>/
        <conversation-id>/
          conversation.db
          repo.json
  user2/
    db/
      <repo>/
        <conversation-id>/
          conversation.db
          repo.json
```

- Mỗi user có **kho DB hội thoại độc lập ở mức thư mục/namespace**, nhưng bên trong vẫn nhiều file `conversation.db` theo hội thoại: **chưa phải một file DB duy nhất/user**.
- Đây là cấu trúc ít sửa nhất theo code hiện có: `package/chat-workspace/src/backend/config.ts` đã nhận `databaseRoot` từ launcher; `catalog.ts` quản lý DB theo đường dẫn từng hội thoại. Cấu hình mới chỉ cần dựng `databaseRoot = users_root/<user_id>/db` từ TOML và ID tin cậy, thay vì lưu một absolute DB path cho mỗi user/hội thoại.
- Khi khởi tạo owner, Gateway/Backend Supervisor (thành phần nội bộ tin cậy) cung cấp `databaseRoot` thuộc đúng user. Không cho client gửi hay override DB root. Backend process cần bị giới hạn quyền filesystem để không đọc namespace người khác.

### B. Một file SQLite cho mỗi user (mục tiêu nếu bắt buộc đúng một DB vật lý/user)

```text
<users_root>/
  user1/
    db/
      conversations.sqlite
  user2/
    db/
      conversations.sqlite
```

- Trong file của một user có `conversations`, `events`, `rows`, `sessions`, metadata và chỉ mục quan hệ tương ứng, với `conversation_id` là một phần khóa định danh.
- **Phải thiết kế migration/refactor lớp persistence và catalog**: cấu trúc hiện có lưu database theo từng hội thoại, không thể đạt cách B chỉ bằng thay `conversation_db_directory`.
- Không đổi Session Runtime, event schema hay paging semantics nếu không có lý do; nên giữ API database hiện hữu thông qua một adapter tương thích.
- Cần benchmark SQLite WAL/transaction/page size, backup/restore, locking và khối lượng dữ liệu của user trước khi chọn chuyển sang cách B.

**Quyết định triển khai theo giai đoạn:** Cách A để tách dữ liệu user và triển khai Gateway/Multi-Backend với ít thay đổi nhất; cách B là tùy chọn kiến trúc rõ ràng nếu yêu cầu sau này là chính xác **một file SQLite cho mỗi user**. Không mô tả A là đã đáp ứng yêu cầu một file/user.

## 4. Ranh giới danh tính và dữ liệu

```text
Client --Access Token--> Gateway
                            |
                       verify user_id
                            |
                       authorize action
                            |
                     Session Owner Registry
                            |
                 chosen Backend (trusted IPC)
                            |
                      user-scoped DB root
                            |
                 conversation access check
                            |
                      read/write Session
```

Gateway lưu **Auth DB** riêng cho `users`, `devices`, `auth_sessions`, token hash và pairing/OIDC identities. Auth DB **không phải** conversation DB. Registry lưu danh tính `user_id` và locator storage namespace ổn định; **bảng route backend chỉ tồn tại theo Session/lease đang hoạt động** (ví dụ `user_id, conversation_id, session_id -> backend_id`), không gán backend vĩnh viễn cho user và không mang nội dung tin nhắn.

- Mọi HTTP JSON body, SSE subscription, history, search, upload, attachments và resync phải được lọc theo **user đã xác thực**; không tin `user_id`/`database_path` do client đưa vào body.
- Chỉ dùng ID user tạo tại server và mapping an toàn, validate đường dẫn, ngăn traversal/symlink escape; backend/sandbox phải áp ACL/quyền filesystem phù hợp. User-level folder **chưa phải** biên cách ly bảo mật nếu mọi backend vẫn có quyền đọc mọi folder.
- Nếu cho phép chia sẻ hội thoại giữa user, phải bổ sung ACL/chính sách chia sẻ có chủ đích và mô hình copy/read-only; **không** lách qua isolation bằng cách đọc DB trực tiếp của user khác.
- Token của provider/model, quyền repository và sandbox không tự động kế thừa từ quyền sở hữu conversation DB. Phải có authorization tách biệt.

## 5. Load balancing và concurrency trên từng DB user

- **Giới hạn user trong V1:** mỗi backend nhận tối đa `capacity.max_users` user khác nhau đang chiếm slot đồng thời theo TOML riêng; nâng số này trong cấu hình để mở rộng sau này. Slot được giữ trong thời gian user còn công việc/Session chưa finalization trên backend, không đếm các tài khoản chỉ tồn tại trong DB.
- **Nhận Session:** Gateway chọn backend healthy còn slot, đủ quyền repository/DB và không có Session/writer xung đột; reserve nguyên tử theo user + conversation/Session, không gán user vĩnh viễn vào backend.
- **Session đang chạy:** tất cả Send tiếp nối, Stop, Pause, Resume, tool event/result, SSE và resync liên quan luôn ở backend đã nhận Session. Không chia một Session qua nhiều backend.
- **Session mới sau khi hoàn tất:** khi Session cũ hoàn thành và đã flush DB, giải phóng owner/lease an toàn thì Gateway có thể chọn backend khác. Nếu nhiều Session của cùng user ở các conversation khác nhau cần ghi cùng metadata/DB, phải khóa/điều phối tránh đồng ghi xung đột; nếu chưa đáp ứng, tuần tự hóa hoặc ghim tạm các công việc xung đột, không biến thành user pin vĩnh viễn.
- **Backend lỗi trong V1:** fail-fast, hiển thị lỗi có cấu trúc; không tự restart, không chuyển Session đang chạy sang backend khác, không tự replay Send. Giữ record Session owner chưa đối chiếu và DB; chỉ sau khởi động lại thủ công và xác minh dữ liệu mới tiếp tục.
- **Nhiều máy:** đảm bảo data có mặt ở backend mới qua storage backend/migration rõ ràng; **không** coi NAS/mounted SQLite là an toàn cho multi-writer nếu chưa xác minh locking và filesystem semantics. Có thể chuyển sang DB server chuyên dụng nếu cần đa writer, nhưng đó là quyết định kiến trúc khác.

## 6. Migration dữ liệu hiện tại (không mất lịch sử)

1. Tạo `user_id` owner cục bộ bền vững khi lần đầu nâng cấp; không thay `user_id` theo mỗi lần khởi động.
2. Xác định toàn bộ database root hiện tại (từ cấu hình đang hiệu lực), inventory hội thoại và repository metadata; không coi `configs/conversation.toml` của source tree là bằng chứng duy nhất về đường dẫn dữ liệu production.
3. Quiesce writes/checkpoint đủ điều kiện; backup dữ liệu và metadata của user trước khi chuyển.
4. Chuyển nguyên trạng dữ liệu sang `<users_root>/<user_id>/db/<repo>/<conversation-id>/` (cách A), hoặc chạy migration có kiểm tra tính toàn vẹn sang `<users_root>/<user_id>/db/conversations.sqlite` (cách B). Trong metadata/cấu hình ứng dụng chỉ giữ đường dẫn tương đối từ `users_root`.
5. Tạo `configs/users.toml` với `users_root` trỏ vào thư mục đã chuyển; cấu hình `max_users` theo backend và cập nhật cách dựng `databaseRoot` cùng **Session owner routing**; đối chiếu số hội thoại/events/attachments, thử paging, Session resume, repository refs và SSE resync. Chỉ đổi nguồn đọc chính sau kiểm chứng; có rollback/backup.
6. Khi hỗ trợ nhiều user, thêm kiểm thử user A không đọc/ghi/search/subscribe được conversation, asset, repository hay database của user B, kể cả nếu client đoán đúng ID.

## 7. Tương thích với Chat Workspace hiện tại

Các file đã đối chiếu khi lập tài liệu:

- `configs/conversation.toml`: dùng `storage.conversation_db_directory`.
- `package/chat-workspace/src/backend/config.ts`: cho phép launcher cung cấp `databaseRoot` trực tiếp.
- `package/chat-workspace/src/backend/catalog.ts`: xây catalog theo `databaseRoot` và mỗi conversation có `conversation.db`/metadata riêng.
- `docs/CHAT_WORKSPACE_RENDERER_BACKEND.md`: Chat Workspace là chủ sở hữu timeline, active Session, paging/resync; không thay contract này chỉ để thêm user namespace.
- `configs/users.toml` **chưa tồn tại trong runtime production**: là file cấu hình cần bổ sung theo quy ước mới, ví dụ trong [`users.example.toml`](users.example.toml). Tránh đồng thời lấy DB root từ `conversation.toml` và `users.toml` như hai nguồn có thể ghi độc lập; khi migration cần một nguồn có thẩm quyền rõ ràng.

**Kết luận:** **Per-User Conversation Storage + User-Scoped Backend Owner + Gateway Identity/Authorization**. Bước A bảo toàn cấu trúc Chat Workspace; bước B chỉ dùng khi chốt yêu cầu một file DB vật lý cho mỗi user, vì sẽ cần migration database thực sự.
