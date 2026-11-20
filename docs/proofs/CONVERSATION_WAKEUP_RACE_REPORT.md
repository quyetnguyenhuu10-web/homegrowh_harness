# Báo cáo hình thức hóa Direct/Group Exchange — 24/10/2026

**Phạm vi:** chỉ hình thức hóa, chốt API đề xuất và đối chiếu code hiện tại; **không triển khai runtime**.

**Nguồn chứng minh thực chạy:** `docs/proofs/ConversationWakeupRace.lean`.

**Kiểm chứng:** Lean 4.35.0; lệnh `lean docs/proofs/ConversationWakeupRace.lean` kết thúc **exit 0**. Có cảnh báo linter về `simpa`/tên lemma deprecated; không có lỗi chứng minh. `#print axioms` xác nhận không có `sorryAx` hoặc axiom tự thêm; chỉ có `propext`, `Classical.choice`, `Quot.sound` của nền Lean.

## 1. Kết luận và phạm vi bảo đảm

Nhiều agent đồng thời gửi **Direct** tới một hội thoại đang ngủ không được trực tiếp gọi `create Send` độc lập. Phải có **một owner tiếp nhận nguyên tử theo target conversation ID**, tuyến tính hóa tất cả lượt gửi, ghi FIFO rồi cấp **duy nhất một lease khởi động** nếu target ngủ. Mọi lần gửi sau gia nhập FIFO, không mở Session thứ hai. Chứng minh bao phủ **mọi chuỗi sự kiện đã tuyến tính hóa** gồm nhận tin, ACK native bắt đầu/kết thúc, native inclusion proof và gửi nhóm.

**Điều kiện tiên quyết chưa được chứng minh cho code thực:** backend phải thực sự triển khai phép chuyển trạng thái nguyên tử; tiến trình native/DB phải tôn trọng fencing token, proof và contract này. Lean không chứng minh hoạt động của TypeScript/C++, OS scheduling, độ bền vật lý của SQLite hay liveness nếu worker treo mãi.

## 2. Mô hình trạng thái chuẩn

```text
Owner(targetConversationId)
  phase = sleeping | starting(leaseId) | running(leaseId) | stopping(leaseId)
  admitted  : append-only ordered request IDs
  pending   : ordered request IDs not yet proved on native model Request
  delivered : proved request IDs
  nextLease : strictly increasing allocation
  groupInbox: Group IDs only; does not acquire a Direct lease
```

Lịch sử thường, Context Room và native Request là ba domain riêng. Không suy luận trạng thái native bằng bubble/UI/DB ACK. Trạng thái `sleeping` chỉ hợp lệ khi **không còn lease chủ động và không còn Direct pending**. Room member status được đọc như value snapshot trước từng Request; không append vào lịch sử Room.

Điểm tuyến tính hóa duy nhất của Direct:

1. `admitDirect(target, requestId, payload)`: validate target/permission, dedup request ID và fingerprint; atomically append pending, nếu sleeping thì **đặt chỗ lease trong cùng thao tác**, trước bất kỳ `await`/spawn nào. Trả receipt có ordinal.
2. `nativeStarted(target, leaseId)`: chỉ `starting(leaseId) → running(leaseId)`. Trễ/sai lease: bỏ qua hoặc trả state error, không chuyển state.
3. `nativeInclusionProof(target, leaseId, requestId, turnId)`: chỉ được commit **đầu pending FIFO** khi native đã chứng thực Request chứa nội dung ID đó. Khi đó dịch đầu pending sang delivered và mới commit user row.
4. `nativeStopping(target, leaseId)`: `running → stopping`; pending giữ nguyên, nhận Direct mới vẫn vào backend FIFO.
5. `nativeClosed(target, leaseId)`: sau xác nhận native thực sự đóng, nếu pending rỗng → sleeping; nếu pending **không rỗng** → `starting(nextLease)` ngay trong cùng transaction, **không có khoảng trống sleeping** để hai sender khởi tạo hai Session.
6. `nativeStartFailed(target, leaseId)`: thất bại khi đang `starting(leaseId)` cũng phải giữ toàn bộ pending và cấp lại một lease mới nếu còn việc; callback từ lease cũ không có quyền đóng lease mới. Retry có thể dùng chính sách backoff, nhưng không drop.

Gặp timeout/ACK không rõ đã được native chấp nhận hay chưa: **không** tự động bỏ pending. Retry có cùng request ID và payload (native dedup), hoặc reconcile bằng native proof/fence. Không tự diễn giải timeout thành native failure. Nếu native từ chối do capacity (128) thì backend giữ backlog chưa chứng thực, dùng backpressure/retry sau khi native có slot; không báo delivered.

## 3. Định lý Lean đã được kernel kiểm tra

| Định lý                                                               | Phát biểu                                                                                                                                    |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `two_simultaneous_wakeups`                                            | Hai sender khác ID từ sleeping có đúng 2 tuần tự hóa A→B hoặc B→A. Mỗi trường hợp chỉ tạo lease **1**, `nextLease=2`, FIFO chứa đúng hai ID. |
| `all_traces_ordered`                                                  | **Với mọi chuỗi hành động hữu hạn**, `admitted = delivered ++ pending`; không mất/nhảy hàng khi nhận, đóng native, proof hoặc Group append.  |
| `all_traces_unique`                                                   | **Với mọi chuỗi**, `admitted.Nodup`; request ID gửi lại không sinh message mới.                                                              |
| `admit_idempotent`                                                    | `admit (admit s id) id = admit s id`.                                                                                                        |
| `all_traces_no_stranded_wakeup`                                       | Với mọi chuỗi, `sleeping → pending = []`. Không thể ngủ khi còn Direct chờ trong mô hình.                                                    |
| `close_with_work_rearms`                                              | Native đóng khi pending còn tin thì queue giữ nguyên, cấp **lease kế** atomically.                                                           |
| `failed_start_with_work_rearms`                                       | Khởi động native thất bại mà còn backlog thì giữ nguyên FIFO và cấp lease mới; không bỏ tin.                                                 |
| `cannot_prove_non_head`                                               | Native inclusion proof không khớp phần tử đầu FIFO không làm thay đổi state.                                                                 |
| `prove_head`                                                          | Proof đúng đầu FIFO chuyển chính xác một ID sang delivered; pending còn lại giữ nguyên.                                                      |
| `stale_start_is_inert`, `stale_stop_is_inert`, `stale_proof_is_inert` | Mọi callback native có `leaseId` không trùng owner hiện tại là vô tác dụng.                                                                  |
| `group_never_wakes`                                                   | Append Group chỉ cập nhật group inbox, không đổi phase hoặc pending Direct.                                                                  |

Lean dùng state machine thuần, một trạng thái owner cho mỗi target. Tương tranh thực được biểu diễn bằng mọi trình tự tuyến tính hóa của các thao tác nguyên tử. `#print axioms` không thấy axiom tùy biến hoặc `sorryAx`. Không có giả định về worker tự chạy xong, do đó **không tuyên bố liveness vô điều kiện**.

## 4. Các API public đề xuất — hợp đồng chốt cho bước implementation

### 4.1. Model-facing tools (chỉ schema, chưa tạo)

| Tool                 | Arguments bắt buộc                           | Semantics                                                                                                                                                    |
| -------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ConversationList`   | `{}`                                         | Liệt kê hội thoại **cùng repository** của caller; backend xác thực repo.                                                                                     |
| `ConversationCreate` | `{}`                                         | Tạo hội thoại mới **trong repository hiện tại**; model không tự chọn filesystem root/permission.                                                             |
| `SendDirect`         | `{targetConversationId, requestId, message}` | Một lệnh theo target; `requestId` idempotent. Sleeping → giành lease và wake; active/starting/stopping → FIFO. Chỉ native inclusion proof mới tạo user row.  |
| `RoomCreate`         | `{}`                                         | Tạo Room với founder là `(conversationId, modelId)` xác thực từ native call, không do model tự khai.                                                         |
| `RoomInvite`         | `{roomId, conversationId}`                   | Thành viên hiện hữu được thêm thành viên khác trong cùng repo, thao tác membership atomically. Không có Leave/Kick.                                          |
| `SendGroup`          | `{roomId, messageId, message}`               | Ghi một tin vào transcript Room; chỉ đưa tới context của các thành viên ở Request tiếp theo. **Không tạo user row, không wake.**                             |
| `RoomDissolve`       | `{roomId}`                                   | Chỉ founder hiện hữu đúng conversation+model được đóng Room. Không rời riêng; xóa quyền projection Room khỏi Request tiếp theo; generation cũ không tái nạp. |

Những tên trên là **API thiết kế đã chốt trong báo cáo, chưa tồn tại**. `RoomInvite` là phép thêm thành viên nguyên tử để giảm state; nếu sau này cần consent riêng thì đó là thay đổi contract.

### 4.2. TypeScript Public — một owner cho phép chuyển trạng thái

**File mới:** `package/chat-workspace/src/backend/conversation_ingress.public.ts`

```ts
type LeaseId = string; // opaque epoch, never from the model
type Admission = { requestId: string; ordinal: string;
  disposition: "reserved" | "queued" | "duplicate"; leaseId: LeaseId };

createConversationIngress(deps): {
  admitDirect(actorId, targetId, requestId, message): Promise<Admission>;
  nativeStarted(targetId, leaseId): void;
  nativeStartFailed(targetId, leaseId, nativeError): Promise<void>;
  nativeStopping(targetId, leaseId): void;
  nativeClosed(targetId, leaseId, nativeCloseProof): Promise<void>;
  nativeInclusionProof(targetId, leaseId, requestId, turnId): Promise<void>;
  inspect(targetId): TargetSnapshot;
};
```

**Contract:** tất cả chuyển owner-state phải tuần tự theo `targetId`; KHÔNG `await` bên trong critical section làm thay đổi phase hoặc cấp lease. DB persistence/receipt có thể async, nhưng không quảng cáo đã admitted trước khi có cơ chế khôi phục theo cùng ID. `nativeClosed` chỉ được chạy sau tín hiệu native authoritative; mọi callback phải có lease. `nativeInclusionProof` phải kiểm tra request ID, target ID, lease ID và vị trí đầu FIFO trước khi commit.

**File mới:** `package/chat-workspace/src/backend/conversation_exchange.public.ts`

```ts
createConversationExchange(deps): {
  list(actor): Promise<ConversationSummary[]>;
  createConversation(actor): Promise<ConversationSummary>;
  createRoom(actor): Promise<RoomId>;
  invite(actor, roomId, targetId): Promise<MembershipReceipt>;
  sendGroup(actor, roomId, messageId, message): Promise<GroupReceipt>;
  dissolve(actor, roomId): Promise<RoomReceipt>;
  snapshotForRequest(targetId, nativePhaseSnapshot): Promise<GroupContextSnapshot>;
};
```

`snapshotForRequest` dựng transcript Room + trạng thái thành viên cho đúng target; lịch sử Group là append-only, trạng thái thành viên là **snapshot thay thế**. Nếu target không hoạt động thì `SendGroup` chỉ lưu bền tin, không đăng ký/khởi động Session. Direct và Group dùng cùng root registry/identity nhưng **không trộn hàng đợi**.

### 4.3. TypeScript Support Public — mỗi nhóm trách nhiệm riêng

Các support dưới đây **chỉ được gọi từ Public sở hữu tên tiền tố**, không support→support:

| File mới                                             | Trách nhiệm                                                                                                                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversation_ingress.admit.support_public.ts`       | Validate, dedup (ID + fingerprint), cấp ordinal và reserve lease atomically.                                                                                         |
| `conversation_ingress.native.support_public.ts`      | Xác thực native event + lease ID; kiểm tra head proof; chuyển `running/stopping/closed`.                                                                             |
| `conversation_ingress.handoff.support_public.ts`     | Quyết định sau native close: ngủ khi queue rỗng, rearm khi còn pending; reconcile ACK mơ hồ.                                                                         |
| `conversation_exchange.membership.support_public.ts` | Kiểm tra cùng repo, founder, thành viên; cập nhật Room; không rời phòng.                                                                                             |
| `conversation_exchange.dispatch.support_public.ts`   | Ghi SendGroup bền và idempotent; chỉ phân phối vào inbox, không wake.                                                                                                |
| `conversation_exchange.snapshot.support_public.ts`   | Xác định group revision + trạng thái native thành viên; dựng fixed context trước Request.                                                                            |
| `session.exchange.support_public.ts`                 | Adapter trong `package/chat-workspace/internal/session/src/`: chuyển trusted ready tool → backend public → native correlated result; đóng gói snapshot theo Request. |

Public chịu orchestration, Support Public chỉ quản trách nhiệm đã nêu, không gọi xuyên file Support và không nắm ownership khác.

### 4.4. Native C++ Public / Support Public dự kiến

| API / file                                                                                                                     | Chính xác phải làm gì                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Đã có:** `enqueue_user_message(Session&, input_id, content)` — `session/enqueue_user_message.public.cpp`                     | Mutex `intervention_mutex`, dedup, FIFO max 128. Dùng cho Direct đang active, không làm phép giành quyền tạo Send của backend.                                                                    |
| **Đã có:** `complete_request(Session&, turn_id)` — `session/complete_request.public.cpp`                                       | Chốt FIFO pending ở ranh giới Request; khi kết thúc nhận can thiệp có khóa; native proof mới xác nhận Request chứa nội dung.                                                                      |
| **Đã có:** `set_runtime_context(Session&, string)` — `session/declare_request.public.cpp`                                      | Nhận snapshot fixed context trước `declare_request`; **replace**, không append. Không đưa Room transcript vào history bị compaction.                                                              |
| **Mới:** `enqueue_group_message(Session&, roomId, sequence, senderId, content)` — `session/enqueue_group_message.public.cpp`   | Mailbox riêng cho Group, idempotent `roomId + sequence`; không enqueue user, không tạo Send, không user row.                                                                                      |
| **Mới:** `set_group_baseline(Session&, roomId, generation, revision, transcript)` — `session/set_group_baseline.public.cpp`    | Trên Session mới, khởi tạo lại transcript Room từ store; không hồi sinh generation đã đóng.                                                                                                       |
| **Mới:** `set_group_members_snapshot(Session&, roomId, generation, members)` — `session/set_group_members_snapshot.public.cpp` | Thay toàn bộ trạng thái thành viên cho Request sau; không append thành message vào transcript.                                                                                                    |
| **Mới:** `close_group_context(Session&, roomId, generation)` — `session/close_group_context.public.cpp`                        | Vô hiệu hóa transcript của Room đã đóng ở Request kế tiếp; callback sai generation không ảnh hưởng Room mới.                                                                                      |
| **Mới:** `declare_request.group_context.support_public.cpp/.h`                                                                 | Tại boundary trước Request, fold Group queue **theo room sequence** vào fixed context snapshot; member-status thay mới; không tạo history/tool row. Chỉ được gọi từ `declare_request.public.cpp`. |
| **Mới:** `complete_request.group_boundary.support_public.cpp/.h`                                                               | Nếu cần native queue group được chuyển về request boundary sau tool loop: duy trì revision và snapshot consistency; chỉ `complete_request.public.cpp` gọi; không gọi support khác.                |

**Quyết định được chốt:** dùng **`set_group_baseline` đúng một lần trên Session mới + `enqueue_group_message` khi có delta**. Trước mọi Request, Chat Workspace đối chiếu revision trong DB và chỉ gửi phần **chưa nhận** theo `roomId + generation + sequence`; native dedup trên bộ ba này, xếp đúng thứ tự rồi fold vào một fixed group context. Cùng một message không thể đi vừa baseline vừa delta để xuất hiện hai lần. Khi đóng Room, gọi `close_group_context`; request đã khởi chạy không sửa. Không dùng thêm đường `set_runtime_context` lặp lại **toàn bộ** Room transcript gây chèn đôi. Mô hình Lean hiện mới chứng minh Group không wake, **chưa chứng minh lịch sử Group đồng nhất giữa mọi thành viên**; việc đối chiếu revision cần proof/integration tests riêng.

### 4.5. Vị trí tích hợp thực tế

- `package/chat-workspace/src/backend/host.public.ts`: `send` hiện **throw** khi `active.has(owner.id)`; bắt buộc tạo đường Direct ingress mới có atomic reservation thay vì gọi thẳng `send` rồi hy vọng queue xử lý. `active.set` hiện nằm trước một `await`, nhưng chỉ dành cho đường UI, chưa giải quyết multi-agent automatic fan-in.
- `package/chat-workspace/internal/session/src/session.public.ts`: native loop đang có `enqueueUserMessage`, `request_status`, `complete_request`, `set_runtime_context`, `on_user_message_request_accepted`. Tool mới được route bằng identity có sẵn, không tự tạo renderer events.
- `package/sessions_v2/src/session/streaming_turn.cpp` và `approve_tool.public.cpp`: trusted external result mới cần whitelist/name/type + exact `turnId/toolIndex/toolCallId` như Extension tools; không xóa những kiểm tra hiện có.
- `package/tools/src/tool_definitions.json`, `tool_groups/`, `configs/runtimev2.toml`: khai báo các tool; không cần thêm manager event vô danh.
- `package/chat-workspace/src/backend/intervention_queue.ts`: hiện là editable, non-durable queue cho UI, không nên sử dụng như nguồn dữ liệu duy nhất của Direct agent messages. Native proof hiện đi qua `intervention_proof.ts`; cần giữ nguyên ý nghĩa proof, không suy từ receipt/DB.

## 5. Điều kiện chặn release và phần Lean CHƯA chứng minh

1. **Linearizability của backend thực:** cần test cạnh tranh nhiều Promise từ tool loop/renderer, lỗi DB và startup. C++ mutex một mình không đảm bảo at-most-one **khởi động** từ sleeping.
2. **Durability / crash recovery:** backend phải lưu admitted ID trước khi ACK và phục hồi pending cùng lease epoch; `nextLease` không được tái dùng sau restart. Nếu native accepted mà kết nối đứt, cần fencing/reconciliation, không drop.
3. **Correctness của native inclusion proof thực:** Lean coi native proof là tín hiệu đúng; phải integration test C++ request body và EventPort. ACK `queued` không phải inclusion proof.
4. **Group FIFO và snapshots:** Lean chỉ chứng minh không wake; thứ tự tin Group, member state theo Request revision, Room founder/dissolve, việc đóng room cùng lúc với append chưa có chứng minh riêng.
5. **Liveness cần fairness:** định lý không thể bảo đảm agent sẽ chạy nếu provider vô hạn treo, bị cancel mãi hoặc OS không schedule.
6. **Giới hạn thực:** native queue tối đa 128, kích thước 64 KiB/tin, context window hữu hạn. Chính sách reject/backpressure phải rõ; không âm thầm bỏ bản ghi hay tự compaction Group.
7. **Exactly once bên ngoài state machine:** dedup trong RAM chưa đủ để bảo đảm không trùng user row sau crash. DB phải có ràng buộc unique key theo `targetId + requestId` và delivery replay.

## 6. Trạng thái nghiệm thu

- **Lean model:** PASS (bằng command trên, lỗi 0; chứng minh mọi trace hữu hạn theo semantics đề xuất).
- **Native/TypeScript runtime:** CHƯA SỬA; **không được ghi PASS**.
- **Public / Support Public:** tên, owner, arguments, pre/post và boundary đã liệt kê để bắt đầu implementation; chưa tạo interfaces trên repo.
- **Điểm kiến trúc đã chốt:** one owner per target; atomic admit+reserve; FIFO+idempotence; lease fencing mọi native callback; proof đúng Request mới tạo user row; Room send không wake và không user row; Room member state refresh trước mỗi Request; chỉ Founder đóng Room.

**Quan trọng:** Đây là chứng minh an toàn cho một máy trạng thái lý tưởng có primitive nguyên tử. Không phải chứng minh “đã giải quyết tất cả race” của Homegrowh Harness ở trạng thái source hiện tại; muốn kết luận đó cần refinement/integration proof nối từng API production vào các transition Lean.
