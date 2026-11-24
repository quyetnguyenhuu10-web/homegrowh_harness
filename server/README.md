# Server — composition root của Homegrowh Harness

> **Experimental / planned retirement:** This Server/Gateway implementation is unfinished and scheduled for removal. Its legacy TypeScript backend launch path is unavailable on the standalone Rust backend branch. It is not a supported deployment path; the instructions below are historical.


**Mục tiêu:** thư mục `D:\homegrowh_harness\server` là nơi đặt composition root và CLI server. Về sau `host/*` chỉ là **client mỏng**, không sở hữu logic backend riêng.

## Đã triển khai — server nội bộ V0

- `server/src/app.public.ts`: server sở hữu cấu hình user, client, hội thoại và Backend; lắp ghép Gateway priority, sequence và SQLite journal từ `@hh/harness-gateway`, không sao chép mã. Hỗ trợ `queue_draft`, `edit_draft`, `remove_draft` (P1), `pause` (P2), `cancel` (P0), **Send văn bản V0** (P3; chưa có ảnh/MCP).
- `server/src/private_http.public.ts`: cổng HTTP **chỉ trên `127.0.0.1`**. `POST /v1/commands` xác thực Bearer, kiểm JSON và trả receipt **đã nhận vào hàng đợi**, không trả kết quả Pause/Stop hoàn tất. `GET /v1/receipts/:requestId` đọc receipt theo principal và request gốc đã xác thực; `GET /health` chỉ báo listener local đang sống.
- `server/src/config.public.ts`: cấu hình từ file JSON cục bộ và biến môi trường; user/backend ID, đường dẫn DB, stream epoch chỉ do server quyết định. **V0 giới hạn một user chủ sở hữu**, có thể có nhiều client ID của cùng user.
- `server/src/backend_process.public.ts`: **server sở hữu spawn/stop backend thật** dưới native Job supervisor; bắt buộc nhận descriptor `workspace_ready` hợp lệ trên stdout, lấy chính xác `/<48-hex>/api` từ URL do backend phát. Không tự restart/failover, không dùng endpoint giả/stale nếu có `spawn`.
- **Backend managed mutation guard (8A–8C):** Mỗi backend do
  server spawn nhận khóa owner 256-bit riêng, không có trong
  `workspace_ready`/URL/client body. Backend xóa token khỏi biến
  môi trường trước khi spawn Session/MCP. Local `POST /api`
  chỉ nhận đúng một header `X-HH-Gateway-Owner` hợp lệ, sai/thiếu
  bị chặn 403 trước khi gọi Session. Server kiểm guard ngay ở
  readiness để không chấp nhận binary cũ chưa có bảo vệ.
- `server/src/backend_event_relay.public.ts`: nhận **sự kiện Backend có thật** từ GET `/<backend-token>/events-after`; xác thực SHA-256/epoch/sequence, lưu upstream cursor và per-client outbox **cùng một giao dịch SQLite FULL**, cấp sequence và cursor/ACK **độc lập cho từng client**. Không phát tán event không có conversationId hoặc mang viewId chưa xác thực.
- `lib/send-id-ledger/`: lib độc lập Node.js 24 SQLite WAL/FULL giữ cố định `[backendId,sendId]` với owner/client/outer requestId và SHA256 của Send input, ngay cả khi backend hoặc server khởi động lại; server boot backfill các Send P3 đã nằm trong journal cũ trước khi cho nhận request mới.
- `lib/draft-id-ledger/`: lib độc lập Node.js 24 SQLite WAL/FULL giữ cố định `[backendId,conversationId,draftId]` theo user/client/outer requestId và SHA256 của draft input; server backfill các `queue_draft` P1 đã tồn tại từ phiên bản trước khi nhận lệnh mới, không tự giải phóng ID khi remove.
- `server/runner/src/main.public.ts`: **owner CLI riêng** theo luật source boundary; spawn toàn bộ backend cấu hình trước khi Gateway khởi chạy, chạy private HTTP listener, bơm hàng đợi bằng hai worker thường và một slot dự phòng Stop; khi backend chết, fail-close và dọn các backend anh em, không tự retry.
- `server/tests`: kiểm thử HTTP, app, CLI boot, SQLite relay, SSE và Send; gồm cả fixture HTTP Node **và canonical Electron Node backend được server spawn thật**.

## Chạy V0 trên máy chủ cục bộ

Yêu cầu Node.js 24, bản build backend root, **Electron Node** và native `job_owner.exe` để containment tiến trình con. Server sẽ **tự spawn Chat Workspace Backend**, không yêu cầu nhập URL bearer do backend sinh ra. Chỉ sử dụng file cấu hình do người vận hành server tạo, **không nhận đường dẫn Backend/API từ client**.

1. Build/test: chạy từ thư mục gốc repository:

       npm --prefix package/harness-gateway run build
       npm --prefix lib/send-id-ledger install --ignore-scripts
       npm --prefix lib/send-id-ledger run build
       npm --prefix lib/draft-id-ledger install --ignore-scripts
       npm --prefix lib/draft-id-ledger run build
       npm --prefix backend install --ignore-scripts
       npm --prefix backend run build
       npm --prefix server install --ignore-scripts
       npm --prefix server/runner install --ignore-scripts
       npm --prefix server test

2. Tạo file JSON cục bộ với cấu trúc như `server/server.example.json`; thay `dbFile` và các đường dẫn `spawn.root/executable/entrypoint/jobOwnerExecutable` bằng **đường dẫn thật** của máy, chọn `workspace` và ID theo user/hội thoại hiện có. `entrypoint` phải trỏ bản build **`backend/dist/main.mjs`** ở root. Server tự lấy endpoint nội bộ khi backend báo ready; **không cấu hình sẵn backend token**.
3. Khởi động bằng PowerShell (tạo secret ngẫu nhiên riêng, **không commit/in token**):

       $env:HH_SERVER_CONFIG_FILE = "D:\homegrowh_harness\server\local.server.json"
       $env:HH_SERVER_INTERNAL_TOKEN = "<replace-with-strong-random-secret>"
       $env:HH_SERVER_PORT = "0"
       npm --prefix server start

`HH_SERVER_PORT=0` cấp cổng loopback tạm. Request gửi `POST /v1/commands` với `Authorization: Bearer ...` và body như:

    {"requestId":"stop-1","command":{"method":"cancel","conversationId":"conversation-1"}}

Phản hồi HTTP `202` và `status:"queued"` chỉ xác nhận Gateway admission. Tiến trình tự dispatch qua Gateway tới Backend; GET receipt có thể cho biết `applied/rejected/processing`, **không phải bằng chứng Session stopped hoặc Send finalized**. Lỗi mất ACK giữ `unresolved` để đối chiếu thủ công; không tự chạy lại Send.

### Send văn bản qua Gateway (lát cắt 6B–6C)

`POST /v1/commands` nhận một lệnh `send` giới hạn, giữ nguyên `input.id` native:

`{"requestId":"send-1","command":{"method":"send","conversationId":"conv-1","input":{"type":"send","id":"send-1","conversationId":"conv-1","text":"Xin chào","items":{"model_id":"MODEL_ID","access":"ACCESS_ID"}}}}`

- Gateway kiểm toàn bộ trường, định dạng Send ID/text/model/access, không cho client chỉ định user/backend/priority. Giới hạn 32 KiB UTF-8 văn bản, JSON Send ≤48 KiB; từ chối `images`, `mcpMentions` và các tùy chọn Composer khác chưa được kiểm chứng.
- Được xếp lane **`start=P3`**, sau **Stop P0 → can thiệp P1 → Pause P2** ở cả App→Gateway và Gateway→Backend. Sau khi backend trả `accepted:true, sendId===input.id`, Gateway lưu receipt **đã chấp nhận Send**, không tự tạo event AI hoàn thành; trạng thái Native Session đến từ event backend riêng.
- Khi mất kết nối/mất reply, journal để lại `processing/unresolved`; không retransmit cùng yêu cầu sau crash/reopen. Đóng Gateway dù đang unresolved phải giải phóng SQLite handle trên Windows, nhưng vẫn báo lỗi cần đối chiếu.
- **Giới hạn còn lại:** backend gốc vẫn giữ map `send_id` trong RAM, nhưng Gateway đã có chỉ mục bền vững bổ sung ở lát cắt 7A–7C dưới đây. Client vẫn phải tái dùng đúng requestId và body khi retry HTTP mất ACK; không tự tạo requestId mới cho cùng Send. Server-managed mode nay có owner guard ngăn direct `POST /api` chỉ bằng URL; legacy/migration mode và mã có quyền đọc secret cùng trust boundary là phạm vi khác.
- **Bổ sung lát cắt 7A–7C:** Gateway hiện **đã chặn hai requestId khác nhau cùng input.id**, kể cả khác thiết bị/hội thoại trên cùng backend và sau khi mở lại SQLite. Claim được ghi **trước** scheduler; lỗi ngay sau claim được giữ unresolved, không xóa rồi gửi lại. Journal cũ được backfill khi server mở. Lát cắt 8 bổ sung HTTP owner guard, nhưng chưa thể khẳng định exactly-once xuyên hai SQLite database của Backend.

### Đối chiếu Send bằng sự kiện backend thật

`GET /v1/sends/evidence?conversationId=conv-1&sendId=send-1` yêu cầu Bearer loopback; chỉ tra cứu Send ID đã được Gateway nhận và hội thoại mà principal có quyền. Response cho biết `reserved`, `evidence.state` (`unknown/running/completed/failed/persisted`) và `recordedProofCount`. Chỉ trạng thái `activity` và `send_persisted` đến từ nguồn backend đã kiểm tra sequence, epoch, body hash mới được ghi làm bằng chứng; không cho client tự xác nhận đã chạy. Trạng thái `unknown` **không có nghĩa chưa chạy**, và không kích hoạt Send lại.

### Composer can thiệp văn bản qua Gateway (lát cắt 9A–9C)

`POST /v1/commands` nhận thêm hai loại command P1:

`{"requestId":"queue-1","command":{"method":"queue_draft","conversationId":"conv-1","input":{"id":"draft-1","conversationId":"conv-1","text":"Nội dung chen vào"}}}`

`{"requestId":"remove-1","command":{"method":"remove_draft","conversationId":"conv-1","draftId":"draft-1"}}`

Backend phải xác nhận chính xác draft đã queued hoặc removed; `202 queued` từ Gateway vẫn chỉ là **đã nhận vào hàng đợi**, không phải native Session đã có yêu cầu mới. Draft text tối đa 65.536 byte UTF-8, Draft ID tối đa 256 byte; HTTP cổng nội bộ mặc định có tổng body cap 64 KiB, nên payload JSON dài sát giới hạn native sẽ bị từ chối trước khi dispatch. Khi mất HTTP ACK vẫn giữ `processing/unresolved`, không tự gọi native lần hai sau restart. Hàng đợi native Draft ở RAM; `confirm_draft` được mở **có điều kiện** ở lát cắt 11 dưới đây, chưa phải full Composer.

### Khóa Draft ID và bằng chứng Native (lát cắt 10A–10C)

Trước mỗi `queue_draft` mới, server ghi một claim bất biến vào
`<gateway.dbFile>.draft-ids.sqlite`, khóa theo backend + hội thoại +
Draft ID. **Hai outer requestId khác nhau dùng cùng Draft ID sẽ bị chặn**,
kể cả từ thiết bị khác và sau khi backend khởi động lại. Nếu claim
commit rồi tiến trình chết trước khi tạo Gateway outbox, yêu cầu
giữ `draft_id_unresolved` và không được retry tự động. Khi upgrade
từ lát cắt 9, server đọc lại các lệnh P1 `queue_draft` đã lưu.

`GET /v1/drafts/evidence?conversationId=conv-1&draftId=draft-1`
yêu cầu Bearer loopback. Chỉ cho user sở hữu hội thoại và Draft ID
đã được Gateway claim. Trả `evidence.state:"unknown"` hoặc
`"confirmed"` cùng epoch/sequence/hash của sự kiện native
`draft_confirmed` đã xác minh, **không trả nội dung Draft**.
Sự kiện `draft_confirmed` của Host legacy vẫn không có Send ID
hoặc mã yêu cầu; trong **server-managed mode** lát cắt 11,
bằng chứng Native mới có thêm `inclusion` để Server đối
chiếu một lệnh xác nhận cụ thể.

### Xác nhận Draft có bằng chứng Native (lát cắt 11A–11D)

`POST /v1/commands` nhận lệnh `confirm_draft` P1 với
JSON nguyên dạng:

`{"requestId":"confirm-outer-1","command":{"method":"confirm_draft","conversationId":"conv-1","draftId":"draft-1"}}`

Server bắt buộc Draft đã có `queue_draft` với **backend-applied
receipt hợp lệ**; nếu chỉ HTTP 202 chưa có Native queue receipt
thì từ chối xác nhận. Server commit một confirmation claim vĩnh
viễn trong `.draft-ids.sqlite` **trước** Gateway P1 admission;
chỉ một outer request và một client được phép confirm Draft
(client có thể khác thiết bị đã queue, miễn cùng user được
xác thực). Không có auto retry nếu mất phản hồi hoặc server
chết giữa hai lần commit SQLite.

Gateway phát sinh mã `request:<SHA256>` nội bộ khi chuyển
App→Gateway sang Gateway→Backend; **không** chuyển trực tiếp
outer requestId vào Native. Backend nhận đúng mã nội bộ,
chỉ phát `draft_confirmed.inclusion:{confirmRequestId,sendId,nativeTurnId}`
sau Native Request callback và tạo user row cũ. Server
dùng immutable Gateway forwarding receipt để đối chiếu
outer request với mã nội bộ rồi đọc source event đã kiểm
SHA256/epoch/sequence. Kết quả `GET /v1/drafts/evidence`
giữ `evidence` diagnostic trước đây và thêm
`confirmation.state:"unknown"|"confirmed"` cùng metadata
`sourceEpoch/sourceId/sourceSequence/messageId/bodyHash/sendId/nativeTurnId`.
Không trả prompt text. **HTTP 202 và Backend accepted không chứng minh
Native đã nhận tin nhắn.**

## Sự kiện Backend → Gateway → client (lát cắt 5A–5C)

Khi bật `"eventRelay": {"enabled": true, "pollMs": 1000}` trong file JSON **được server tin cậy**, server sẽ đọc lại nhật ký immutable của backend từ cursor đã lưu, bắt đầu **trước** khi mở HTTP ingress. Khi đang chạy, server kiểm tra sự kiện mới theo chu kỳ cấu hình (250–60.000 ms). Việc kiểm tra này chỉ là **GET read-only**; khi lệch hash, gap/epoch hoặc upstream không sẵn sàng, server fail-close thay vì giả vờ đã bắt kịp.

Endpoint chỉ tồn tại trên cổng `127.0.0.1` và đòi hỏi `Authorization: Bearer ...`:

- `GET /v1/events?conversationId=conv-1&after=0&limit=64`: trả `{streamEpoch,headSequence,nextSequence,hasMore,events}`; mỗi event có `sequence`, `sourceId`, `sourceSequence`, `messageId`, `bodyHash` và **`bodyJson` gốc**. `after` là cursor của client đó, không phải sequence toàn backend. Giới hạn đọc 1–512 event.
- `POST /v1/events/ack` với body `{"conversationId":"conv-1","sequence":"1","bodyHash":"sha256:<64hex>"}`: chỉ ghi ACK nếu đây là đúng sequence kế tiếp và hash của event đã lưu; lặp lại ACK hiện hành được phép, nhảy cóc/sai hash bị từ chối. Thành công trả `{"status":"cursor_applied","cursor":"1"}`. Đây là **ACK đã áp dụng sự kiện ở mức giao thức**, không phải Send/Pause/Stop đã hoàn tất.
- `GET /v1/events/stream?conversationId=conv-1&after=0`: **SSE nội bộ** từ cùng client outbox, hỗ trợ `Last-Event-ID` là sequence **của client**, không dùng sequence backend; mỗi frame gửi `streamEpoch,sequence,sourceId,sourceSequence,messageId,bodyHash,bodyJson` (giữ nguyên body/hash, không tạo event khác). Tự phân trang 512+, đọc event mới theo chu kỳ 350 ms, heartbeat, tối đa 32 stream và giới hạn 3 giây backpressure. SSE **không tự ACK**, client phải áp dụng an toàn rồi `POST /v1/events/ack`.

Sự kiện lưu trên backend có thể là global hoặc theo `viewId`. Do Gateway hiện chưa có registry view đã xác thực theo từng thiết bị, **chỉ event có conversationId đã được server cấp quyền, không có viewId** mới được phân phối. Cursor upstream vẫn tăng cho event bị lọc để không tạo gap giả; mỗi client nhận luồng đã lọc có sequence riêng. Không lộ URL bearer nội bộ Backend.

SQLite relay: file riêng `<gateway.dbFile>.events.sqlite`, lưu chính sách user/client/conversation và epoch; cấu hình owner thay đổi không tự tái sử dụng dữ liệu cũ. Bản V0 chỉ có **một user được phép**, bearer HTTP hiện ràng buộc một principal được chọn; bộ máy relay có nhiều cursor client nhưng **chưa có OAuth/ghép thiết bị thực tế**. Relay giới hạn 100.000 source records và 100.000 bản giao sự kiện, không tự xóa khi đầy — fail-closed cho đến khi có chính sách snapshot/GC. **SSE client mới** lấy sự kiện từ SQLite này; Backend→Gateway vẫn đọc JSON theo chu kỳ (chưa phải streaming riêng từ backend).

**Nghiệm thu 5A–5C:** backend Node.js **27/27 PASS**; server Node.js **49/49 PASS** bao gồm HTTP GET/ACK, 520 sự kiện phân trang, ACK độc lập hai client, restart, kiểm SHA/gap/epoch và đọc backend canonical Electron Node thực; Gateway library **44/44 PASS**; strict source-boundary gate **0**. Cấu hình `eventRelay.enabled` mặc định `false` để không ngầm mở đường sự kiện trên server V0 cũ; file mẫu `server/server.example.json` bật rõ `true`.

**Nghiệm thu bổ sung 6A–6C:** `npm --prefix server test` **62/62 PASS**, gồm 9 bài SSE TCP thực và 4 bài Send server (HTTP admission, P3 priority, dedup, lost reply/reopen/Windows SQLite); `npm --prefix package/harness-gateway test` **54/54 PASS** (10 bài Send mới), Gateway stress 2.000 lượt/4-hop PASS. SSE vẫn chỉ trên loopback có Bearer và không tự thay thế SDK/web client hiện tại.

**Nghiệm thu lát cắt 7A–7C:** `npm --prefix lib/send-id-ledger test` **10/10 PASS**, stress **1.250 claims** và tranh chấp ba tiến trình; server có thêm kiểm thử Send-ID recovery/migration và native source evidence, gồm runner API evidence thực. Toàn bộ TypeScript/source-boundary và server regression phải tiếp tục giữ xanh.

**Nghiệm thu 8A–8C:** Backend **36/36 PASS**,
Gateway **56/56 PASS**, Server **73/73 PASS**; canonical Electron
Node trực tiếp bị chặn POST không có owner header, server nhận Backend
có guard ngay khi khởi động, legacy Host vẫn hoạt động. TypeScript
và lint PASS; strict source gate 0. Chi tiết:
[`BACKEND_OWNER_BOUNDARY_PLAN.md`](BACKEND_OWNER_BOUNDARY_PLAN.md).

**Nghiệm thu 9A–9C:** Gateway **67/67 PASS**,
stress **2/2 PASS** (2.000 lượt 4-hop và 128 chu kỳ Draft),
Server **76/76 PASS** gồm kiểm thử HTTP thật, P1 FIFO,
cross-device auth, lost ACK/SQLite reopen. Kế hoạch:
[`DRAFT_CONTROL_PLAN.md`](DRAFT_CONTROL_PLAN.md).

**Nghiệm thu 10A–10C:** Draft-ID lib **10/10 PASS**,
1.250 claim + tranh chấp ba tiến trình; server **87/87 PASS**
bao gồm 7 bài proof native, 4 bài claim/HTTP/legacy migration mới;
TypeScript và lint PASS, strict source gate **0 vi phạm**.
Chi tiết: [`DRAFT_ID_RECOVERY_PLAN.md`](DRAFT_ID_RECOVERY_PLAN.md).

**Nghiệm thu 11A–11D:** Backend **43/43 PASS**,
DesktopProtocol **19/19 PASS**, Draft-ID ledger v2
**19/19 PASS** (1.250 queue+confirmation pairs),
Gateway **70/70 PASS**, Server **93/93 PASS**;
TypeScript/scoped lint PASS, strict source gate **0**.
Kế hoạch: [`CONFIRM_DRAFT_NATIVE_PROOF_PLAN.md`](CONFIRM_DRAFT_NATIVE_PROOF_PLAN.md).

### History/Paging với View ID theo thiết bị (lát cắt 12)

Backend root **đã có sẵn** `open/page/resync/release_view`
và `createIndexedHistoryPaging`; Server không sao chép
thuật toán ấy. Chỉ với **Backend managed** có owner token,
Server cho phép client có Bearer sử dụng View read-plane:

- `POST /v1/views` với body `{"conversationId":"conv-1"}`:
  Server tự sinh `view-<UUID>`, ghi SQLite View lease
  bất biến trước Backend `open`, luôn gửi
  `secondary:true` để không thay primary View của
  Host cũ. Kết quả có `viewId,state,selection`.
- `GET /v1/views/<viewId>/resync?conversationId=conv-1`:
  đọc bounded snapshot chính xác từ Backend,
  chỉ thiết bị sở hữu View truy cập được.
- `POST /v1/views/<viewId>/page` với body
  `{"conversationId":"conv-1","page":{"type":"page","requestId":1,"direction":"older"}}`:
  Server ghi fence `paging` và lưu `requestId/direction`
  **trước** Native request; chỉ sau chính xác
  `batch.response.requestId`, hướng và
  `hasMore/hasOlder/hasNewer` mới ghi hoàn tất.
  Mất ACK hoặc phản hồi sai thì giữ `paging`
  qua restart, không thử lại hoặc tự trang tiếp.
  Có thể `resync` để đọc và mở View mới sau
  khi giải phóng View cũ.
- `DELETE /v1/views/<viewId>` với body
  `{"conversationId":"conv-1"}`: thu hồi View
  lease vĩnh viễn **trước** Native cleanup;
  không liên quan Stop/Session finalization.

Source event `render` có `viewId` được phân phối
theo chính View ledger. Không có claim, sai thiết bị
hoặc nested viewId giả sẽ không tới client.
Mỗi client có event sequence/ACK riêng, không sửa
body/hash nguồn. Nguyên tắc không gửi lại thao tác
nghiệp vụ khi mất ACK vẫn được giữ.

**Kiểm thử tại lát cắt 12:** Gateway View adapter
**75/75 PASS** (+5), Server full **102/102 PASS**,
View-ID ledger v2 **25/25 PASS**
(1.250 page claims/reopen, tranh chấp ba processes),
kiểm tra 522 sự kiện qua mốc 512;
TypeScript/lint PASS, source-boundary 0. Kế hoạch chi tiết:
[`VIEW_HISTORY_PAGING_PLAN.md`](VIEW_HISTORY_PAGING_PLAN.md).

Đây là **read-plane riêng có xác thực + durable View
lease**; chưa phải toàn bộ RPC View đi qua bốn hop
priority journal như Send/Stop/Intervention.
Sau Backend crash Native View RAM/cursor không
tự khôi phục từ ledger. Legacy Host vẫn dùng đường
cũ; chưa chuyển SDK Desktop/Web/Mobile.

### Slice 13 — SDK verified replay và View command bốn hop

`@hh/chat-client` có `createVerifiedClientEventReplay`
và `createClientViewRpc`, dùng lại keyed buffer/
resync, kiểm SHA256/sequence/epoch/chủ View
trước apply và chỉ ACK sau khi apply thành công.
SDK **43/43 PASS**.

`lib/priority-transport` thêm `view_page` P3
dưới Stop P0, Draft P1 và Pause P2,
không cho receipt giả `session_start`.
Priority library **21/21 PASS**, stress 5.120.

`@hh/harness-gateway/view-command` có bốn hop
journal bền vững theo device, immutable
request ID và read-only transport receipt
(khác Backend `render`); Gateway **90/90 PASS**.
Server có `viewRoute` và `pageFromGateway`,
bridge quyền thiết bị qua immutable Native
Page ledger; kiểm thử end-to-end Server↔SDK
qua HTTP thật với hai client. Server full
**105/105 PASS** khi chạy serial.

**Chưa kích hoạt View command bốn hop cho
production:** View protocol hiện chưa chia
chung một priority arbiter với Session.
Không cho hàng đợi P3 riêng vượt Stop.
Phải hợp nhất scheduler rồi mới chuyển ingress.
Chi tiết: [`VIEW_SEQUENCE_CLIENT_PLAN.md`](VIEW_SEQUENCE_CLIENT_PLAN.md).

Khi backend bất ngờ chết, server đóng ingress, không spawn lại hay chuyển Session sang backend khác. Native Job supervisor cần tồn tại để không để lại Session/native child ma; nếu thiếu supervisor thì khởi chạy backend production **bị từ chối**, không lén fallback sang tiến trình Node độc lập. `apiUrl` tĩnh vẫn được nhận chỉ để kiểm tương thích giai đoạn migration, không phải đường chạy đích.

## Ranh giới tương lai

`host/*` giữ UI, navigation, composer, tương tác thiết bị và cache phía client; phần lớn Send/History/Intervention và stream AI về sau phải đi qua server. **Chưa** chuyển Host Desktop/Web/Mobile sang mô hình này, vì V0 chưa có TLS/OAuth, ghép thiết bị, backend multi-user DB isolation, full `ChatInput`/`draft_queue_list`, View RPC 4-hop parity, SDK client xác minh gap/epoch và ACK end-to-end. `viewId` đã được server cấp và xác thực theo thiết bị trong read-plane riêng, nhưng Native View RAM không hồi phục qua crash. `confirm_draft` text-only hiện đã có Native request correlation và durable claim, nhưng không phải distributed exactly-once. Server-managed Backend đã có owner guard cho mutation, nhưng không có process-memory sandbox và legacy migration path còn khác trust boundary; Backend Session DB và SQLite event journal chưa chung giao dịch atomic. Không expose cổng V0 ra LAN/Internet hoặc tuyên bố server V1 production đã hoàn tất.

Chi tiết: [kế hoạch server](IMPLEMENTATION_PLAN.md), [kế hoạch tổng](../docs/server/IMPLEMENTATION_PLAN.md) và [mô hình kiến trúc](../docs/server/SERVER_ARCHITECTURE_MODELS.md).
