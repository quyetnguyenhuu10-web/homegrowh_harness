# Exchange tối giản — Public API và race contract

Ngày chốt: 24/10/2026. **Đây là đặc tả triển khai, chưa phải runtime đã được sửa.**

## 1. Phạm vi

- Chỉ hỗ trợ 2 hình thức: `SendDirect` và `SendGroup`.
- **Không** có crash recovery, checkpoint DB, restore epoch, đồng bộ đa Host, retry vô hạn hay persistent session registry mới.
- RAM thuộc một Chat Workspace Host đang chạy. Đóng Host thì pending exchange mất; không hứa khôi phục.
- Có thể dùng DB lịch sử hội thoại như hiện tại; **không** lấy DB ACK/UI làm bằng chứng native Request đã nhận Direct.
- Phiên trao đổi tập thể: room founder cố định theo định danh conversation + model được Host xác thực. Thành viên mời thêm thành viên; không có leave/kick; chỉ founder đóng phòng. Không xóa/cancel các Session khi đóng phòng.
- Context nhóm là transcript **chỉ những tin agent chủ động gửi qua SendGroup**, cộng bảng trạng thái thành viên cập nhật trước từng Request; không chia sẻ history/context riêng của agent; không compaction.

## 2. Model-facing tool schemas tối thiểu

| Tool | Arguments model được cấp | Hợp đồng |
|---|---|---|
| `ConversationList` | `{}` | Liệt kê hội thoại cùng repository hiện tại. |
| `ConversationCreate` | `{}` | Tạo hội thoại mới trong repository hiện tại. |
| `RoomCreate` | `{}` | Tạo room mới; caller được ghi nhận là founder. |
| `RoomInvite` | `{roomId, targetConversationId}` | Bất kỳ thành viên nào mời thêm, cùng repo; không có leave/kick. |
| `RoomDissolve` | `{roomId}` | Chỉ founder đóng room; snapshot tiếp theo bỏ room, Request đang chạy không bị sửa. |
| **`SendGroup`** | **`{roomId, message}`** | Append transcript nhóm theo sequence; KHÔNG user row; KHÔNG đánh thức. |
| **`SendDirect`** | **`{targetConversationId, message}`** | Gửi 1:1; tạo user row qua Send/User FIFO; đánh thức khi sleeping. |

**Không bắt model tự đặt `requestId`/`messageId`.** Tool layer sử dụng identity của native ready tool call `(conversationId, sendId, turnId, toolIndex, toolCallId)` để tạo correlation ID idempotent. Không để model giả danh sender/founder hoặc tự chọn quyền/model của đích.

**Receipt `SendDirect`**: `{requestId, status: "accepted", targetConversationId}` = đã vào FIFO, **không** có nghĩa native Request đã chứa message. Native proof sau đó mới cho phép commit user row, trừ initial Send theo đường user Send hiện có.

**Receipt `SendGroup`**: `{roomId, sequence, status: "appended"}` = đã append vào transcript Room, **không** có nghĩa mọi agent đã nhận/đọc.

## 3. Backend Public/Support Public (hợp đồng phải triển khai)

**`package/chat-workspace/src/backend/conversation_ingress.public.ts`** — owner DUY NHẤT theo `targetConversationId`:

```ts
type Phase =
  | {kind:"sleeping"}
  | {kind:"starting"; epoch:number}
  | {kind:"running"; epoch:number}
  | {kind:"stopping"; epoch:number};
type DirectReceipt = { requestId:string; targetConversationId:string; status:"accepted"|"duplicate" };
interface ConversationIngressPublic {
  sendDirect(actor:TrustedActor, targetId:string, toolCallId:string, message:string): DirectReceipt;
  nativeStarted(targetId:string, epoch:number): void;
  nativeStartFailed(targetId:string, epoch:number, error:HHError): void;
  nativeStopping(targetId:string, epoch:number): void;
  nativeClosed(targetId:string, epoch:number): void;
  nativeIncluded(targetId:string, epoch:number, requestId:string, turnId:string): void;
  snapshot(targetId:string): {phase:Phase; pending:number};
}
```

**Atomicity:** `sendDirect` chạy đồng bộ phần sửa Map của target (không `await`): dedup toolCallId, append FIFO, và sleeping → starting(epoch mới) **trong cùng một bước**. Spawn native sau bước này. Nếu đã starting/running/stopping thì CHỈ append FIFO; không spawn thêm. Khi native end/start failure, atomic handoff quyết định sleeping nếu queue rỗng, hoặc reserve epoch mới nếu còn pending.

**C++ FIFO:** Active native Session dùng `enqueue_user_message` hiện có; accept/duplicate không tự tạo user row. Một ID chỉ commit khi `user_message_request_accepted` tương ứng đúng epoch/turn/head. Initial Direct tới sleeping đi qua Send ban đầu (user row đường chuẩn của Host), các Direct còn lại dùng FIFO. Phải giữ owner/backend backlog cho trường hợp native queue full hoặc từ chối do closing.

**Hỗ trợ Public (tách theo trách nhiệm, chỉ Public sở hữu gọi, không support→support):**

| File | Vai trò |
|---|---|
| `conversation_ingress.admit.support_public.ts` | Atomic FIFO admission + dedup + nếu sleeping thì reserve đúng 1 epoch. |
| `conversation_ingress.native.support_public.ts` | Fencing native events theo target/epoch, tiêu thụ proof đúng FIFO head. |
| `conversation_ingress.handoff.support_public.ts` | Native close/start failure: next-epoch reserve nếu còn pending, không mở cửa sổ sleeping. |

**`package/chat-workspace/src/backend/conversation_exchange.public.ts`** — room membership/transcript RAM:

```ts
interface ConversationExchangePublic {
  list(actor:TrustedActor): ConversationSummary[];
  createConversation(actor:TrustedActor): Promise<ConversationSummary>;
  createRoom(actor:TrustedActor): RoomId;
  invite(actor:TrustedActor, roomId:RoomId, targetId:string): MembershipReceipt;
  dissolve(actor:TrustedActor, roomId:RoomId): void;
  sendGroup(actor:TrustedActor, roomId:RoomId, toolCallId:string, message:string): GroupReceipt;
  snapshotForRequest(targetId:string, statuses:ReadonlyMap<string,NativePhase>): GroupSnapshot;
}
```

| Support Public | Vai trò |
|---|---|
| `conversation_exchange.membership.support_public.ts` | Founder, membership, cùng repo, kiểm tra quyền. |
| `conversation_exchange.group_log.support_public.ts` | Append `SendGroup` có sequence + toolCallId dedup; không đụng Session. |
| `conversation_exchange.snapshot.support_public.ts` | Transcript + trạng thái từng thành viên, lấy revision cho một Request. |

**Native Group API mới duy nhất:** `enqueue_group_message(Session&, roomId, generation, sequence, senderId, content)`. C++ giữ inbox Group theo Session, fold **đúng thứ tự sequence** vào fixed group context tại ranh giới `declare_request`; không đưa vào user queue, không tạo user row, không tạo Send. Chat Workspace Host giữ Room transcript trong RAM: nếu Session chưa có thì chỉ append RAM, **không đánh thức**; khi Session được tạo thì đưa Room transcript hiện tại vào native group inbox một lần (dedup theo `roomId + generation + sequence`); sau đó chỉ chuyển delta. Không cần `set_group_baseline`, `close_group_context`, `restore_state` hay `reconcile_db` API mới. Host cũng không được chèn Room transcript qua `set_runtime_context` để tránh chèn đôi.

**`package/chat-workspace/internal/session/src/session.public.ts`** (public điều phối Session hiện có):
- Khi `status.next_tool.ready`: gọi backend public theo trusted actor, trả `external_tool_result` bằng `turnId/toolIndex/toolCallId` gốc.
- Trước **mọi** `declare_request`: lấy `runtimeState.snapshot()` + **snapshot trạng thái thành viên** từ `exchange.snapshotForRequest()`, gọi **một lần** `set_runtime_context`. Transcript Room thuộc native group inbox, không nằm trong payload này. C++ fold group inbox theo revision vào fixed context tại cùng boundary.
- Nhận native inclusion event cùng epoch; không dựng row từ tool ACK.

**Session Support Public**: `session.exchange.support_public.ts` giải mã các tool Exchange, kiểm tra argument, định tuyến callback và đóng gói external result; không giữ membership/session state. C++ `streaming_turn.cpp` và `approve_tool.public.cpp` thêm whitelist trusted tool mới đúng original call identity, không đổi provider loop hoặc C++ user FIFO.

## 4. Race linearization — điều cần chứng minh, không cần recovery

Trạng thái target: `Sleeping → Starting(e) → Running(e) → Stopping(e) → Sleeping`.

Với 2 sender A và C cùng gửi tới B sleeping, chỉ hai thứ tự tuyến tính hóa:

```text
A trước C:  A append #1 + reserve(e1); C append #2; only Session(e1)
C trước A:  C append #1 + reserve(e1); A append #2; only Session(e1)
```

Native đang đóng + Direct đến đồng thời: cùng owner nối queue; khi native close(e1) được xác thực, owner cấp e2 nếu queue không rỗng. Native ACK/proof/close cũ từ e1 không ảnh hưởng e2.

Nhóm: `SendGroup` chỉ append Room RAM log. Agent sleeping giữ sleeping; active agent lấy group revision mới ở Request sau. Thành viên thấy trạng thái `sleeping/starting/running/stopping` tại lần snapshot đó; trạng thái có thể đổi ngay sau snapshot và không là quyền thao tác.

**Kết quả Lean 4.35.0 (theo model riêng):** `docs/proofs/ConversationWakeupRace.lean` đã PASS. Có theorem `two_simultaneous_wakeups`, `all_traces_ordered`, `all_traces_unique`, `all_traces_no_stranded_wakeup`, `stale_proof_is_inert`, `failed_start_with_work_rearms`, `group_never_wakes`. Không có `sorry`. Đây là an toàn của máy trạng thái sau tuyến tính hóa, **không** tự chứng minh TS/C++ production đã implement.

**Ngoài phạm vi chốt:** crash recovery, đa process owner, tự đánh thức vì Group, nén transcript nhóm, exact delivery khi Host bị kill, fairness của OS/provider. Không được claim các thuộc tính đó.
