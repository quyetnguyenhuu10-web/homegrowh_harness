# @hh/sequence-replay

Thư viện TypeScript **không phụ thuộc thư viện khác**: quản lý sequence, body digest, cursor, ACK và replay envelope **trong bộ nhớ** cho một chiều truyền. Tầng composition tạo các instance độc lập cho 4 hop:

1. App → Gateway (request).
2. Gateway → Backend (request).
3. Backend → Gateway (event).
4. Gateway → App (event).

## Public API

- `createSequenceSender({streamId, streamEpoch, digest, maxEntries?})`: `publish(messageId, body)`, `replay(afterSequence, limit?)`, `receipt(messageId)`, `acknowledge(receiverId, cursor)`, `acknowledged(receiverId)`, `head()`.
- `createSequenceReceiver({streamId, streamEpoch, digest, maxBuffered?, maxHistory?, maxAhead?})`: `receive(envelope)`, `drain(async apply)`, `cursor()`.
- `canonicalJson(body)`: chuẩn hóa key JSON thứ tự JS UTF-16, từ chối getter/toJSON, cycle, sparse array, NaN và non-JSON. **Không** tuyên bố tương thích RFC 8785; cả hai đầu bắt buộc dùng cùng canonicalization.
- Caller truyền adapter SHA-256 từ nền tảng: `digest(canonical) => "sha256:" + lowercaseHex`; hash chỉ nhằm phát hiện mismatch, không thay xác thực.
- Sequence là chuỗi số nguyên `uint64`, không phải JSON number kém chính xác. Scope, epoch, identity và digest được kiểm ở receiver.
- `receive` có thể giữ event đến sớm nhưng **chưa đổi cursor**. `drain` chỉ tiến cursor sau khi callback xử lý xong thành công. Bản ghi trùng không gọi lại callback.
- `replay` và `receipt` là API đọc; không kích hoạt lại lệnh, không retry Send hoặc nhắn chen. Khi quá cửa sổ retention, trả `replay_unavailable` thay vì đoán hoặc phát bản sai.

## Trách nhiệm không thuộc library

Thư viện **chưa** cung cấp persistent journal, identity/ACL, HTTP/SSE, Gateway queue, DB user root, Session Runtime, process restart/failover. Muốn triển khai production phải compose một bộ lưu bền vững **trước khi phát envelope**, lưu receipt xử lý thành công **trước ACK**, và khôi phục đúng epoch sau restart thủ công. Nếu callback có side effect đã commit nhưng đánh rơi ACK, composition phải tra ledger/idempotency thay vì thực thi lệnh lần hai. Sự đúng đắn này chưa được chứng minh bởi bản lib RAM.

Không dùng sender replay để tự chạy lại yêu cầu nghiệp vụ; chỉ dùng envelope/receipt để đối chiếu. Backend vẫn là chủ sở hữu kết quả `edit_draft`; UI chỉ cập nhật sau ACK backend authoritative được relay theo sequence.

## Chạy kiểm thử từ repo root

    npm --prefix lib/sequence-replay run typecheck
    npm --prefix lib/sequence-replay test
    npm --prefix lib/sequence-replay run stress
    node scripts/architecture/check_source_boundaries.mjs

Các test thử trên bốn hop độc lập: gap/out of order, duplicate, body mismatch, sai scope/epoch, lost ACK, lưu giữ có hạn, lỗi callback không ACK, nhiều thiết bị; stress 4 × 2.000 envelope có mất, đảo thứ tự và duplicate.
