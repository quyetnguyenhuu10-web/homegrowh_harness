# @hh/sequence-journal

Lát cắt SQLite độc lập cho **bốn hop** App → Gateway, Gateway → Backend, Backend → Gateway, Gateway → App. Node.js **24+** / built-in `node:sqlite`. Không phụ thuộc `lib/sequence-replay` hoặc lib/package khác.

## Ranh giới trách nhiệm

- `lib/sequence-replay` (đã có) là primitive thuần: canonicalize JSON, kiểm sequence/gap/buffer/ACK trong RAM.
- **`lib/sequence-journal` (mới) là durable ledger:** ghi sequence + JSON body nguyên vẹn + SHA-256 vào SQLite **trước gửi**, truy xuất read-only/replay, lưu ACK mỗi receiver; ở chiều nhận lưu `staged → processing → applied/rejected` và cursor đã xử lý **trong transaction**.
- Gateway/Backend/SDK **sẽ compose** hai lib qua Public API; không có quan hệ phụ thuộc giữa hai lib. Chúng sở hữu auth, business execution, DB hội thoại, queue, streaming, Session affinity và quyền truy cập.

## Public API

`openSequenceJournal(filePath, {maxAhead?, maxStaged?})` trả:

| API | Bất biến |
| --- | --- |
| `appendOutgoing(scope, messageId, bodyJson)` | Cấp sequence và commit body/hash atomically, trước khi gửi qua network; cùng ID/body trả envelope cũ, cùng ID khác body lỗi |
| `replayOutgoing(scope, afterSequence, limit?)` | Trả **đúng bản gốc** theo thứ tự; không tự thực thi lại lệnh |
| `outgoingReceipt(scope, messageId)` | Đối chiếu read-only sau mất ACK |
| `ackOutgoing(scope, receiverId, cursor)` / `outgoingAck(...)` | Lưu cursor ACK riêng mỗi thiết bị, không cho vượt head hoặc lùi |
| `stageIncoming(scope, envelope)` | Kiểm hash, sequence, scope/epoch, duplicate/gap và lưu body bất biến; **chưa xử lý nghiệp vụ** |
| `claimNextIncoming(scope)` | Chỉ claim sequence kế tiếp, ghi `processing` **trước** khi business handler chạy |
| `settleIncoming(scope, sequence, "applied" \| "rejected", resultJson)` | Chỉ khi có bằng chứng backend chấp nhận/từ chối, transaction ghi result/receipt + cursor |
| `incomingReceipt(scope, messageId)` / `incomingCursor(scope)` | Đọc trạng thái có thẩm quyền; `processing` tồn tại sau crash là **unresolved**, không tự chạy lại |
| `close()` | Đóng SQLite rõ ràng, không tự restart |

**Scope** là `{direction, streamId, streamEpoch}`; mỗi chiều có bộ đếm riêng. `direction` thuộc `app_to_gateway`, `gateway_to_backend`, `backend_to_gateway`, `gateway_to_app`. Sequence là chuỗi uint64 decimal chuẩn, được lưu theo khóa text zero-padded 20 ký tự để không mất độ chính xác khi SQLite so sánh. Epoch thay đổi bị chặn đến khi có quy trình bàn giao/chụp snapshot bên ngoài.

`bodyJson` phải là JSON nghiệp vụ đã canonicalize bằng `canonicalJson` của `lib/sequence-replay` (caller compose), hoặc một bộ canonicalization được hai đầu cam kết giống nhau. Journal bảo toàn **đúng byte JSON**, tính SHA-256 lại ở chiều nhận, phát hiện mismatch; hai JSON khác cách viết/whitespace sẽ được xem là hai body khác nhau.

## Crash semantics — không được bỏ qua

- `processing` chỉ có nghĩa backend **có thể đã nhận/thực thi**; nếu tiến trình chết trước `settleIncoming`, sau khi người vận hành khởi động lại, `claimNextIncoming` trả `unresolved` và **không tự chạy lại Send, edit, confirm hay tool**. Phải đối chiếu receipt có thẩm quyền từ backend thật.
- SQLite journal của Gateway/Backend **không tạo transaction chung với SQLite hội thoại/native model side effect**. Vì vậy chưa có bảo đảm exactly-once nghiệp vụ end-to-end; muốn đạt phải compose với business idempotency ledger hoặc commit chung tại owner có thẩm quyền.
- SQLite sử dụng WAL, `synchronous=FULL`, `BEGIN IMMEDIATE`, busy timeout 5 giây. Không dùng `:memory:` vì API này cam kết disk durability. Người gọi quản lý backup, retention, dung lượng đĩa và file path an toàn. **Chưa có pruning/quota**, file có thể tăng theo thời gian.
- Journal **không tự khôi phục tiến trình**: V1 vẫn fail-fast. Hành động read-only replay khi các tiến trình còn sống, hoặc được khởi động thủ công, **khác với thực thi lại request**.

## Kiểm thử

Từ thư mục gốc repository:

    npm --prefix lib/sequence-journal run typecheck
    npm --prefix lib/sequence-journal test
    npm --prefix lib/sequence-journal run stress
    node scripts/architecture/check_source_boundaries.mjs

Kiểm thử dùng SQLite thật trong temp dir, reopen sau crash thực tế (`process.exit`), 2-3 writer/connection, 4 hop độc lập, duplicate/mismatch/ACK/gap/epoch/limits và stress **4 × 1.000** envelope dropped/reordered/duplicated qua đóng/mở lại DB. Chưa thay đổi Chat Workspace HTTP/SSE hoặc UI production.
