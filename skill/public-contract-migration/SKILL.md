---
name: public-contract-migration
description: Migration Public API gắn với DAG Public/Support Public/Leaf/Shared Leaf, owner duy nhất và loại bỏ legacy sai trách nhiệm. Đóng phạm vi bằng dependency graph, giữ contract hợp lệ nhưng không tái tạo mã bẩn/đường cũ thừa; dùng evidence graph, fresh reproducer/verifier, negative architecture verification, incremental checks và recovery để nghiệm thu.
---

# Public Contract Migration — Proof-Gated, Repository-Grounded Public Replacement

## Mục đích và quy tắc nền

**Đích đến:** thay implementation nhưng giữ **các hợp đồng còn hợp lệ theo ownership đã chốt** mà caller, hệ thống tích hợp và các boundary có thể quan sát được. Đầu vào/đầu ra đúng là **cần**, nhưng chưa **đủ**: phải giữ error, event, thứ tự nhân quả, side effect, persistence, ownership, lifecycle, concurrency, retry/cancel/cleanup và recovery **trong phạm vi trách nhiệm chính thức**.

**Không dịch file sang file, không port legacy mặc định.** Phân tích implementation cũ để rút ra và thử nghiệm **hợp đồng hợp lệ**, đồng thời phát hiện code/đường gọi/trách nhiệm thừa hoặc thuộc owner khác. Chọn cấu trúc implementation đích độc lập; chỉ giữ chi tiết nội bộ khi đó là ràng buộc đã chốt, boundary thực tế (ABI/IPC/wire/file/schema), hoặc điều kiện bắt buộc để bảo toàn **hành vi còn thuộc scope**. Bản Public đích nhỏ hơn nguồn vẫn có thể đúng và được ưu tiên nếu loại bỏ được legacy không hợp lệ.

**Bất biến Root/Chat (không ngoại lệ):** Target DAG chỉ có cạnh Chat → Root.
Root là capability provider độc lập, không gửi HTTP/RPC, callback hoặc yêu cầu
nghiệp vụ đặc thù sang Chat; không lưu/nhận Chat endpoint, không đọc tài nguyên
vật lý của Chat. Chat chủ động sử dụng public API/SSE của Root, compose nghiệp
vụ và submit kết quả qua API chung; Root chỉ phát sự kiện trạng thái của chính
nó và kiểm tra correlation. Hai backend bắt buộc chạy được trên hai máy vật
lý khác nhau, không dùng chung filesystem/IPC. Cấm khôi phục active-repository
prompt/endpoint đã loại bỏ. Đánh dấu mọi cạnh Root → Chat là forbidden_edges;
không coi việc đổi HTTP gọi ngược thành SSE operation nghiệp vụ là đã loại
bỏ phụ thuộc. Không chứng nhận khả năng chạy hai máy chỉ từ test cùng máy.

**Bốn nhóm chứng cứ, không được đánh đồng:**

1. **Source-grounded knowledge proof:** biên bản vòng đời và bất biến được đối chiếu source và test baseline, với khoảng trống được khai báo.
2. **Document + repository reconstruction proof:** agent triển khai nhận **biên bản đã khóa và repository/source gốc tại các điểm đọc được chỉ rõ**, có thể tra cứu source để tái tạo đúng Public theo ownership/contract mà không cần dựa vào trao đổi miệng hoặc lịch sử hội thoại của A.
3. **Same-language substitution proof:** bản tái tạo cùng ngôn ngữ thực sự thay được Public gốc dưới differential, held-out và integration tests độc lập.
4. **Migration proof:** bản ngôn ngữ đích giữ tương đương hành vi và vượt qua phép thử tích hợp/cutover.

Không gọi một nhóm chứng cứ là nhóm khác. **Mục tiêu không phải tái tạo từ số 0 hoặc chứng minh agent không thể nhìn source.** Mục tiêu là từ **tài liệu đủ rõ + các điểm đọc repo/source có provenance** tái tạo được Public đúng contract bằng implementation có owner rõ; sau đó verifier độc lập xác nhận thực thi. Đọc source gốc **được phép và cần thiết khi tài liệu chỉ điểm đọc**; không coi quyền đọc source là `G3 BLOCKED`. Không chuyển sang port sản xuất khi chưa đủ bằng chứng về hành vi, biên dịch, ownership và phép thử thay thế. Giữ bí mật held-out/expected riêng của verifier và không dùng dữ liệu kiểm thử chưa công bố để chỉnh lời giải.

## Khi nào kích hoạt

Dùng cho yêu cầu port TypeScript → Rust, C++ → Rust, thay runtime/backend, viết replacement Public, audit parity, hoặc chuẩn bị spec để thay implementation mà giữ caller cũ. Với các repo không có convention Public/Leaf, áp dụng **tinh thần contract/slice** nhưng không giả định tên file hay luật import mà repo chưa quy định.

Đối với Homegrowh Harness, đọc và tuân thủ `AGENTS.md`, `CONTRACT.md`, `docs/ENGINEERING_RULES.md`, `docs/ERROR_SCHEMA.md` và các public headers/schemas thực tế. Không thay semantic đã công bố khi chỉ được giao migration. Không bỏ qua quyết định/scope người dùng đã chốt.

## Bản đồ phụ thuộc: đọc theo từng Public, không đi ngang

```text
Caller / Host / Session
   ├── Public A ─── Support thuộc A ─── Leaf X ─── Shared Leaf S (nếu có)
   │          └──────────────────────── Leaf Y
   └── Public B ─── Support thuộc B ─── Leaf Z
              └─────────────────────── Leaf Y

Trong một lib áp dụng quy tắc cô lập:
Public A   -X-> Public B
Support A  -X-> Support B
Leaf X     -X-> Leaf Y
Shared S   -X-> Public/Support/Leaf/Shared khác
```

- **Public:** điểm vào tự trị sở hữu một nhóm operations, orchestration và lifecycle. Một file có thể có nhiều operation, một operation có thể được chia thành các test slices.
- **Support Public:** thuộc đúng một Public; vẫn là một phần tầng Public; được owner Public gọi, không gọi Support khác hay Public khác.
- **Leaf:** thao tác độc lập; không gọi/import leaf khác trong cùng lib; có thể được nhiều Public tái sử dụng.
- **Shared Leaf:** primitive dùng chung có biện minh, không trở thành manager/workflow; chỉ nghiên cứu một lần rồi tham chiếu evidence khi xuất hiện ở slice khác.
- **Caller:** nếu nhiều Public cần phối hợp, caller/Session compose qua public contract. Không đổi kiến trúc thành Public A gọi Public B.
- **Boundary chéo:** các Public có thể chia sẻ state, DB, process, event bus, handle, lock, filesystem dù không import nhau. Ghi rõ owner và test giao điểm. Không đánh đồng *không import* với *không tương tác*.

**Khi phân tích Public A:** chỉ đọc public declaration/implementation A, Support thuộc A, Leaf/Shared Leaf reachable và các hệ thống bên ngoài nó thực sự gọi. Khi gặp Public B, dừng tại **hợp đồng của B**; chỉ khảo sát implementation B trong một slice B riêng. Không mở cả thư viện chỉ vì có thể mở được.

## Ràng buộc kiến trúc bắt buộc — quy trình được dẫn dắt bởi DAG

**Skill này không phải bộ bước migration độc lập với kiến trúc nguồn.** Với Homegrowh Harness, chính luật tổ chức **Public tự trị → Support Public thuộc owner → Leaf độc lập → Shared Leaf primitive** trong `docs/ENGINEERING_RULES.md` tạo ra những lát cắt có thể đọc, xuất biên bản và kiểm chứng riêng. Phải khai thác cấu trúc này **ở mọi gate**, không xem DAG là một tối ưu tùy chọn. Đọc [dag-driven-verification.md](references/dag-driven-verification.md) để lập, kiểm toán và khai thác đồ thị.

**Ba loại đồ thị, ba chức năng không được đánh đồng:**

1. **Source Dependency DAG** (`caller → dependency`): các Public là gốc slice; các cạnh qua Support thuộc Public, Leaf, Shared Leaf và external boundary có owner rõ. Quy định **phạm vi đọc, tái sử dụng chứng cứ, thứ tự kiểm và tập chịu ảnh hưởng khi thay đổi**. Nhiều Public dùng một Leaf không biến DAG thành cây riêng biệt; không nhân bản Leaf/chứng cứ cho mỗi Public.
2. **Knowledge/Verification Provenance DAG**: `source revision → contract/transition/invariant evidence → knowledge revision → test request → implementation revision → independent verification run → gate decision`. Mỗi node/version có ID/hash; kết quả PASS chỉ hợp lệ với đúng các dependency/evidence nó dựa vào. History bất biến, sửa bằng revision mới và cạnh `supersedes`; registry chỉ là index có thể tái dựng.
3. **Runtime Interaction Graph**: shared DB/process/state, event/callback, lock, caller composition. **Có thể chứa chu trình**, phải phân tích riêng và đưa vào integration/fault/concurrency tests; **không** ép thành DAG và không xem DAG import là bằng chứng độc lập hành vi.

**Thực thi bắt buộc theo cấu trúc:**

- **Đọc top-down:** bắt đầu tại contract của Public thực sự được caller dùng; duyệt **reachable closure** qua các cạnh hợp lệ, dừng ở boundary. Khảo sát không mở rộng tùy tiện sang Public khác.
- **Đánh giá dependency-first khi cần:** cache/cite bằng chứng Leaf/Shared Leaf đã chứng minh theo **source hash + contract/scope + test fixture**; chứng minh invariant của Public và lifecycle ở đúng owner, không biến migration thành port tất cả leaf từ dưới lên.
- **Đóng gói riêng từng Public:** Knowledge Package phải chứa `dependency_manifest` (node/edge IDs, loại cạnh, owner, source refs/hash, bằng chứng có thể tái dùng, các external boundaries), danh sách shared-resource/composition interactions, và **source_read_map**: file/path + vị trí đọc (symbol/line range), lý do đọc, owner, revision/hash, ranh giới dừng. Reproducer được đọc source gốc và các dependency/caller đã chỉ định trực tiếp trong repo ở revision khóa; không mặc định quét/port cả repo hoặc Public khác.
- **Tính impact trước khi chạy lại:** khi một node/contract/evidence thay đổi, đi theo **reverse dependency edges** tìm Public-slices bị ảnh hưởng; tiếp theo mở rộng sang interaction/integration tests liên quan. Đánh dấu `STALE` **theo phạm vi**, không xóa PASS lịch sử, không mặc định kiểm lại toàn repository. Kiểm tra cả thay đổi ngầm của boundary, fixture và source revision.
- **Khôi phục bằng đồ thị:** nếu tài liệu/index lộn xộn, tái dựng node/edge/provenance từ manifests, Git và test artifacts; báo cạnh/owner/hash thiếu hoặc mâu thuẫn. Không suy đoán node current theo tên file/timestamp, không tự nối cạnh chỉ vì hai file giống tên.

**Gate kiến trúc:** không phát Knowledge Package hay xác nhận `PASS` khi thiếu dependency closure của slice, không rõ owner của cạnh quan trọng, vòng dependency vi phạm luật repo, hoặc impact của thay đổi chưa được xác định. Ghi `UNKNOWN/BLOCKED` rồi làm rõ bằng source và phép thử. **DAG chỉ hỗ trợ kiểm chứng có phạm vi; không tự nó chứng minh behavioral parity.**

### Granularity Gate — mỗi Public một bản tri thức độc lập

- **Bắt buộc một Knowledge Package riêng cho từng Public owner**, kể cả Support Public có contract/lifecycle độc lập và các owner được xuất từ cùng một file. Danh sách file, bản tóm tắt theo nhóm nghiệp vụ hoặc một package chung cho nhiều Public không thay thế các bản tri thức riêng. Public nhiều method cùng owner vẫn có một package nhưng từng method/event phải có contract và transition/test map riêng.
- Inventory phải xuất từ export/caller/reachable DAG thực tế; mỗi Public có stable ID, owner, source revision/hash, package path, dependency/caller edges, trạng thái evidence. Public ngoài phạm vi phải có lý do `KEEP_EXTERNAL/REMOVE/UNKNOWN` và consumer evidence; không tự bỏ sót vì tên file không chứa public. Shared Leaf có hồ sơ dependency riêng khi mang invariant xuyên Public.
- Mỗi bản phải đủ để một agent mới tự triển khai: exact inputs/outputs/wire/error, validation/defaults/bounds, lifecycle và state/transition/effect/receipt, concurrency/race/cancel/retry/cleanup, resource/durability/ownership, source_read_map (symbol/range/revision/hash), dependency closure/interaction graph, KEEP/TRANSFER/REMOVE/forbidden edges, ZERO POLLING audit và test matrix từng invariant (positive, negative, fault, substitution). Nêu rõ hành vi quan sát được, suy luận thiết kế đích và unknown chưa kiểm chứng; không thay nội dung bằng boilerplate hoặc chỉ dẫn chung “đọc file”.
- A kiểm toán inventory ↔ package ↔ source ↔ test evidence từng Public. Thiếu package, thiếu contract critical hoặc gộp owner sai là `BLOCKED`; không tính một nhóm tài liệu là nhiều Public hoàn thành. Mọi revision mới giữ lịch sử và khóa hash riêng; phạm vi PASS của một Public không lan sang Public khác.

## Contract Preservation + Ownership Enforcement + Legacy Elimination — ràng buộc xuyên suốt

### ABSOLUTE CHAT INDEPENDENCE — hard gate cho Chat Rust

- Toàn bộ source, crate nội bộ, dependency implementation, build và runtime Chat Rust phải nằm trong `package/chat-workspace/`. Cấm import, copy, đọc làm mẫu, trích xuất shared crate hoặc tái sử dụng bất kỳ implementation Root nào (kể cả error, IPC, CBOR, HTTP/SSE, utility). Cấm dependency build tới Root hoặc SDK TS nghiệp vụ, Node sidecar, TS fallback, Root private DB/state và duplicate owner. Quy tắc này ưu tiên hơn mọi gợi ý reuse primitive ở G3/G4 đối với Chat.
- Chỉ port symbol có caller thực từ source dependency gốc + public contract; Rust std/Cargo bên thứ ba được phép, không bắt buộc offline. Root là external HTTP/SSE service, Native C++ là external execution authority qua public wire. Canonical schema/DSL/data được phép có provenance và version, không dùng chung implementation. ZERO POLLING không ngoại lệ.
- Gate: chứng minh 0 source/build edge Root, 0 internal implementation ngoài Chat, build từ bản sao độc lập không chứa Root hoặc TS SDK, runtime không fallback, actual Native receipt và parity; vi phạm dù test xanh là FAIL. Dependency chưa rõ caller/contract hoặc thiếu event/receipt là BLOCKED.
- Sau mỗi Public đã đủ gate áp dụng, ghi biên bản bàn giao với source revision/hash, target path, contract, edge cases, evidence và status; dọn bản hướng dẫn migration tạm của phần hoàn tất theo yêu cầu người dùng, không làm mất frozen oracle/evidence, provenance hoặc lịch sử FAIL. Không xóa dossier chưa hoàn tất.

**Kiểm chứng tương đương hành vi không phải bảo tồn mọi hành vi lịch sử.** Việc một hàm/endpoint từng chạy hoặc có test PASS không khiến nó trở thành trách nhiệm hợp lệ. **Owner chính thức là tiêu chuẩn chọn phạm vi**, dựa trên contract/thiết kế đã chốt và consumer thực, không dựa vào code còn tồn tại. Đọc [ownership-cleanup-verification.md](references/ownership-cleanup-verification.md) trước khi lập baseline, xuất biên bản hoặc port.

- **Phân loại mọi capability và đường thực thi:** `KEEP` (contract hợp lệ thuộc Public này), `TRANSFER` (owner khác đã được chỉ định), `REMOVE` (dead/obsolete/duplicate/sai ownership), `TRANSITION` (consumer thực vẫn phụ thuộc, cần kế hoạch chuyển tiếp có điều kiện kết thúc), hoặc `UNKNOWN/BLOCKED` (chưa đủ chứng cứ). Ghi owner, consumer, source/call-site evidence, trạng thái migration và phép thử tương ứng trong `ownership_manifest`.
- **Một trách nhiệm, một owner có thẩm quyền:** nếu A sở hữu lifecycle Model và B không cần quản lý Model để vận hành, B không được giữ implementation, API quản trị, route/RPC reverse, grant/permission, config, fallback hay compatibility shim của chức năng đó chỉ vì trước kia đã có. Consumer còn phụ thuộc phải được điều hướng sang contract của A và kiểm chứng, **không biến B thành owner thứ hai**.
- **Legacy được khảo sát để loại bỏ, không giao tái tạo:** baseline cũ có thể là evidence của hành vi lịch sử; các hành vi `TRANSFER/REMOVE` **không** được đưa vào Knowledge Package như requirement của B hoặc fixture parity bắt buộc. Giữ chứng cứ khảo sát cũ trong audit/history; test contract hợp lệ so A/B/C, còn legacy thuộc **negative checks** về sự vắng mặt ở B/C.
- **Không viện cớ compatibility để giữ mãi:** trạng thái `TRANSITION` chỉ chấp nhận khi có consumer và deadline/exit condition rõ, owner chịu trách nhiệm, đường chuyển consumer, test và quyết định tháo bỏ; adapter (nếu thực sự cần) chỉ ở boundary được phê duyệt, không mang orchestration/state/permission của owner cũ. **Nếu đường cũ còn sống khi nhiệm vụ yêu cầu tách hoàn toàn, G6 = BLOCKED, không COMPLETE**.
- **Negative Architecture Verification:** ngoài chứng minh đường hợp lệ hoạt động, phải chứng minh đường bị cấm đã biến mất: source/runtime registrations, exports, imports, RPC/HTTP handlers, config/flags, granted permissions, process startup, sidecars, tests chỉ bảo vệ legacy, fallback và data access trái owner. Dùng static search + build/export/route inspection + runtime negative tests + integration. Không xóa history/baseline evidence hay dữ liệu persistent khi chưa có phương án migrate.
- **DAG phải phản ánh kiến trúc đích:** ghi `forbidden_edges` và `removed_capabilities` cạnh `allowed_edges`. Source DAG gốc có thể chứa legacy để điều tra; **Target DAG không được tái tạo chúng**. Việc giữ lại một cạnh sai ownership dù không được gọi trong happy path vẫn là architectural defect.

**Ownership Cleanup Gate (áp dụng trong G0–G6):** chỉ nhận `PASS` khi có căn cứ rõ về owner/contract hợp lệ, consumer legacy được chuyển, các đường bị cấm không còn truy cập/thực thi được và tests chứng minh cả **positive behavior + negative architecture**. Không tự xóa public contract còn consumer; trước tiên giải quyết chuyển owner/consumer hợp lệ, nếu không thể thì `BLOCKED`, **không dùng điều đó để bình thường hóa legacy vĩnh viễn**.

### ZERO POLLING — cấm tuyệt đối cơ chế polling (G0–G6)

**Polling là forbidden capability, không có ngoại lệ cho implementation tái tạo, implementation đích hoặc hệ thống sau cutover.** Cấm mọi cơ chế chủ động kiểm tra lặp lại trạng thái, điều kiện, dữ liệu, queue, process, file, DB, HTTP/RPC/IPC để phát hiện thay đổi, readiness, completion, ACK, EOF, cancellation hoặc shutdown. Cấm cả polling có giới hạn số lần/thời gian, interval dài, backoff, busy-wait/spin, vòng lặp sleep rồi đọc lại, timer tự lập lịch, long polling và polling ẩn dưới helper/adapter/dependency/feature flag/fallback. Không giữ code polling chết hoặc không bật mặc định.

- **Chỉ dùng cơ chế event-driven:** owner phát event/notification/receipt tại đúng transition; consumer chờ bằng subscription/stream (SSE, WebSocket, IPC push), awaitable completion, channel, condition variable, OS notification hoặc blocking wait thực sự có wake-up. Đăng ký và đọc snapshot ban đầu phải có cơ chế chống missed wake-up/race; xử lý cancel, EOF, disconnect và cleanup bằng tín hiệu thực. Thiếu event/receipt thì bổ sung contract tại owner có thẩm quyền; không thay bằng polling hoặc tự suy diễn completion.
- **Phân biệt theo ngữ nghĩa:** deadline/timeout một lần, heartbeat push phục vụ liveness, retry có giới hạn sau lỗi I/O thực sự, đọc snapshot theo yêu cầu rõ ràng của caller và runtime/OS readiness được đánh thức bằng event (kể cả Rust Future::poll do Waker kích hoạt) không phải cơ chế polling. Không được lợi dụng các cơ chế này để lặp lại truy vấn cho tới khi trạng thái mong muốn xuất hiện. Cấm retry theo trạng thái pending/not-ready hoặc timer để dò completion.
- **Nếu source gốc có polling:** ghi rõ `REMOVE` trong ownership/legacy manifest và `forbidden_edges/removed_capabilities` trong target graph; giữ source/baseline lịch sử làm evidence, không biến polling thành contract `KEEP`, không tái tạo trong B hoặc port sang Rust. Chuyển consumer sang event/receipt thật, kiểm chứng hành vi hợp lệ; không viện compatibility, parity hay test cũ xanh để giữ polling tạm thời. Không xóa/sửa evidence đã khóa.
- **Kiểm chứng bắt buộc:** audit toàn bộ reachable closure, runtime graph, registrations, dependencies, config, code không dùng, timer/loop/retry và fallback; thực thi negative test xác nhận không phát sinh truy vấn định kỳ khi idle/chờ trạng thái, đồng thời chứng minh tiến triển chỉ từ event/receipt thật, kể cả race, mất kết nối, cancel và shutdown. Test harness cũng phải chờ tín hiệu/completion thật, không dùng sleep-and-check/poll-until làm đồng bộ hóa hay bằng chứng. Static grep đơn lẻ không đủ; lưu trace và source provenance.
- **Gate cứng:** bất kỳ cơ chế polling còn tồn tại trong phạm vi thay thế là architectural FAIL; thiếu bằng chứng vắng mặt hoặc thiếu event contract là BLOCKED. Không xác nhận PASS/COMPLETE, không chuyển gate/cutover cho slice bị ảnh hưởng dù mọi behavioral test đều xanh. Áp dụng cả khi người dùng miễn một gate kiểm chứng; miễn gate không phải miễn ZERO POLLING. Đối với evidence PASS lịch sử, bảo toàn kết quả cũ và audit impact theo policy mới, không tự kế thừa kết luận phù hợp kiến trúc.

## Phân vai và sự độc lập của bằng chứng

Tách **trách nhiệm triển khai/kiểm chứng**, nguồn dữ liệu và bằng chứng theo revision; quyền đọc source gốc **không phải** tiêu chí phân cách agent:

| Vai trò | Được làm | Không được làm để tự chứng nhận |
| --- | --- | --- |
| **A — Knowledge Author / Gatekeeper / Test Requester** | Đọc Public gốc, lập bản đồ, **xuất bản biên bản và phát hành yêu cầu kiểm thử** với tiêu chí, phạm vi, oracle và artifacts bắt buộc; kiểm tra kết quả độc lập để quyết định gate | Không tự implementation bản tái tạo rồi lấy đó chứng minh biên bản của mình; không tự đóng vai verifier hoặc chấm PASS từ lời báo cáo |
| **B — Reproducer** | Nhận biên bản đã khóa, **source_read_map** và repo tại revision khóa; được đọc implementation gốc/caller/dependencies **ở các điểm tài liệu chỉ**, rồi viết replacement trong branch riêng | Không truy cập hidden held-out/expected của verifier; không lấy code copy/forward/proxy để che giấu ownership sai; không dùng báo cáo verifier làm thay đổi test |
| **C — Independent Verifier** | Có quyền chạy oracle gốc, differential/held-out/substitution tests; giữ bí mật held-out, xuất trace và kết quả gắn revision | Không viết implementation thay B, không chuyển private held-out/expected cho B; không xác nhận dựa trên báo cáo không thể kiểm tra |

**Tách biệt thật:** agent triển khai có thể đọc source gốc theo tài liệu; điều cần độc lập là **người/agent kiểm chứng và bộ held-out**, không phải bí mật source production. Không dùng A tự code rồi tự chấm; C không được tham gia implementation hoặc tiết lộ hidden tests. **Mỗi revision tri thức sau FAIL được giao cho reproducer mới, mỗi đợt đánh giá chính thức có verifier mới**; lưu định danh, phạm vi đã đọc và giới hạn của bằng chứng. Không tự suy ra `BLOCKED` chỉ vì B/C có quyền xem repository chung.

**Quyền đọc / giới hạn sửa:** B được đọc repo nguồn **kể cả implementation Public gốc** theo `source_read_map` nhưng chỉ sửa branch/worktree được giao. C giữ bộ held-out riêng, khóa hash trước khi xem code B và không công bố expected/test body cho B trong đợt. Worktree giúp cô lập **thay đổi và dữ liệu test**, không cần ACL từ chối đọc source gốc. Chỉ dùng `BLOCKED` khi thiếu dữ liệu/source/test cần thiết, không thể chứng minh test thực sự chạy trên replacement, vi phạm ownership, hoặc verifier/held-out mất độc lập.

**Bản ghi tri thức là một artifact có provenance:** khóa revision/hash trước khi giao B, ghi nguồn và giới hạn của từng khẳng định, mapping invariant → transition → test, cách tái chạy, owner của state và boundary; tách những *giả thuyết* chưa kiểm chứng khỏi *hành vi đã quan sát*. Biên bản phải tự đủ để người mới sử dụng, không viện đến lời giải thích từ A hoặc lịch sử chat.

**Quy tắc từng đợt:** nếu tài liệu thiếu/sai, A xuất revision/hash mới và bổ sung điểm đọc có provenance trước lần triển khai kế tiếp, giao cho **reproducer mới**. Mọi phiên kiểm chính thức phải có Test Request/version/hash và **verifier độc lập mới của từng đợt** giữ held-out chưa lộ. Quyền xem source và evidence lịch sử **không tự động làm mất hiệu lực phép thử**, nhưng mọi exposure tới private held-out trước khi khóa/verifier kiểm phải ghi rõ. A giữ vai trò Knowledge Author/Gatekeeper, không tự code và chấm kết quả.

**Protocol đợt kiểm chứng:** A ghi `round_id`, `knowledge_revision/hash`, `reproducer_agent_id`, `verifier_agent_id`, `test_request_revision/hash`, fixture/test-suite hash, quyền truy cập hiệu lực và kết quả. Mỗi yêu cầu kiểm thử do A xuất trước khi verifier chạy phải nêu rõ **Public-slice, baseline, phép thử bắt buộc, tiêu chí PASS/FAIL/BLOCKED, yêu cầu trace/exit code/first divergence**; không tự thêm tiêu chí để hợp thức hóa kết quả. **Một verifier = một đợt kiểm**; nếu cần kiểm lại sau sửa lỗi hoặc phát hành biên bản mới, khởi tạo verifier khác, không nối tiếp phiên của verifier cũ.

### Phân công bắt buộc: A dựng workspace trước, B/C nhận việc sau

**A (agent điều phối/Gatekeeper) trực tiếp chịu trách nhiệm về Git và môi trường giao việc.** Khi công việc cần branch/worktree cô lập, A phải **tự thực thi** tạo branch, checkout worktree, chuẩn bị phạm vi file và kiểm tra trạng thái **trước khi gọi agent mới**. Không giao cho B/C hay một agent phụ nhiệm vụ chung chung “tự tạo branch/worktree rồi làm tiếp”; làm thế đảo ngược trách nhiệm và khiến agent triển khai phải xử lý môi trường thay cho A. Nếu đã có một worktree phù hợp, A tự xác minh và tái sử dụng, không tạo trùng.

**Thứ tự không được đảo:** (1) A kiểm tra repo/branch/HEAD, `git status --short --branch`, `git worktree list`, tên branch/path đã tồn tại và thay đổi chưa commit; (2) A tạo branch + `git worktree add -b ...` để **checkout nhánh đó trong thư mục riêng**, không tự checkout/đè lên working tree đang có việc; (3) A chuẩn bị Knowledge Package, **source_read_map** (điểm đọc trong repo), contracts/owner/dependency manifest và bảo vệ held-out riêng của C; (4) A tự xác minh `branch`, `HEAD`, `status`, đường dẫn tuyệt đối, hash source/knowledge và phạm vi **được đọc so với được sửa**; (5) **chỉ sau đó** A spawn B/C với branch, worktree, base commit, điểm đọc source, phạm vi sửa, test contract và điều cấm rõ ràng. B sở hữu implementation; C sở hữu verification; **A không viết thay implementation B hoặc kiểm thử thay C**.

**Tách quyền đọc với quyền sửa/kiểm chứng:** branch/worktree là điều kiện chuẩn bị nơi làm việc, **không phải biện pháp khóa đọc source**. B được đọc source gốc có chỉ dẫn; quyền đó **không còn là blocker của G3**. Tách riêng hidden tests và các tài nguyên mutable, không để B sửa oracle hoặc tự đánh PASS. Việc chưa có ACL/mount chặn đọc original chỉ là ghi chú môi trường (khi cần), không làm fail gate. Xem [isolated-test-protocol.md](references/isolated-test-protocol.md).

## Knowledge Reconciliation & Recovery — không giả định tài liệu luôn gọn gàng

**Nguyên tắc:** tài liệu có thể bị đặt sai chỗ, trùng tên, bị chỉnh sau khi PASS, mất index hoặc có revision mâu thuẫn. Skill **không được dựa vào việc mọi agent tương lai luôn làm đúng**. Mọi tri thức phải có thể được kiểm toán, truy nguyên, sửa và xác minh lại mà không phá hủy chứng cứ lịch sử. Xem [knowledge-reconciliation-recovery.md](references/knowledge-reconciliation-recovery.md) để thực hiện.

1. **Danh tính độc lập với đường dẫn:** gắn `public_id`, `slice_id`, `knowledge_revision`, `source_revision`, `round_id`, `artifact_id/hash` cho mọi biên bản và bằng chứng. Tên file, vị trí và thời gian sửa cuối **không** xác định biên bản đúng hoặc hiện hành.
2. **Registry là chỉ mục dẫn đường, không phải nguồn sự thật:** registry trỏ đến provenance và evidence được khóa; trạng thái `PASS` chỉ được suy ra từ các phép kiểm đã chạy với **đúng hash nội dung, source revision, test suite/fixture, phạm vi và điều kiện cách ly agent**. Nếu index mất/hỏng, tái dựng từ source, Git history, manifests và test artifacts thay vì đoán.
3. **Bảo toàn chứng cứ:** không ghi đè/xóa lịch sử FAIL, bản revision cũ, oracle outputs hoặc test requests đã phát hành. Thêm bản mới với quan hệ `supersedes`/reason; lưu diff, log sửa và phương án hoàn tác. Nếu bằng chứng đã mất và không thể xác thực, đánh dấu `BLOCKED`, không chế tạo lại kết quả.
4. **Kiểm toán trước khi tin:** khi bắt đầu một Public-slice, trước khi giao gói tri thức cho agent mới, **trước mỗi gate** và ngay khi phát hiện bất thường, rà soát index ↔ record ↔ hash ↔ Git ↔ test run ↔ agent identity. Phát hiện thiếu, trùng, orphan, conflict, nguồn đã đổi, liên kết sai, `PASS` không đúng revision và test không còn hợp lệ.
5. **Phân biệt đổi tổ chức với đổi ngữ nghĩa:** di chuyển/đổi tên không đổi **nội dung đã khóa** chỉ cần kiểm tra lại pointer/hash/link/permissions. Sửa invariant, contract, lifecycle, fixture hoặc source có thể ảnh hưởng hành vi thì tạo revision mới, đánh dấu chứng cứ cũ `STALE/SUPERSEDED` theo phạm vi, lập yêu cầu kiểm chứng mới. Nếu sửa biên bản do chưa đạt, **fresh reproducer**; mỗi đợt kiểm lại, **fresh verifier**, như G3.
6. **Không tự hợp nhất mâu thuẫn:** khi nhiều record cùng nhận là hiện hành, metadata mâu thuẫn, hoặc thiếu evidence để chọn, giữ nguyên originals và đánh dấu `CONFLICT/BLOCKED`; đối chiếu source + baseline oracle + phạm vi test trước khi quyết định. **Bản mới nhất không mặc nhiên là bản đúng nhất**; bản PASS cũ có thể trở nên không còn hiệu lực khi source thay đổi.
7. **Sửa chữa hai pha:** trước tiên xuất báo cáo kiểm toán + **đề xuất diff/dry-run** và lưu manifest/hash cũ; sau đó sửa tối thiểu có provenance, không làm mất dữ liệu. Rebuild index như một phép chiếu có thể tái lập từ evidence; chạy integrity checks sau sửa. Nếu nội dung hành vi thay đổi, phải chạy đúng gate với fresh agents; chỉ khi mọi phụ thuộc/chứng cứ hợp lệ mới khôi phục `PASS`.

**Trạng thái quản trị không lẫn với trạng thái test:** `CURRENT-VERIFIED` (cùng revision đã PASS), `UNVERIFIED`, `STALE`, `SUPERSEDED`, `CONFLICT`, `MISSING-EVIDENCE`. `STALE` không có nghĩa test cũ thực sự FAIL; `PASS` cũ vẫn là sự kiện lịch sử nhưng **không còn là bằng chứng cho bản mới**. Không đưa biên bản `CONFLICT/STALE/MISSING-EVIDENCE` vào gói giao cho reproducer như một nguồn đã được nghiệm thu.

**Khả năng phục hồi là tiêu chí thiết kế:** một agent mới, không có ngữ cảnh trước, phải có thể dựng lại quan hệ `Public → knowledge revision → test request → reproducer → verifier → result` từ evidence còn lưu và xác định phần chưa thể khôi phục. Nếu không làm được, **dừng gate**, lập báo cáo khoảng trống và phục hồi theo protocol; không bắt đầu port dựa trên tài liệu không nhất quán.

## Quy trình bắt buộc có cổng

### G0 — Khóa phạm vi, baseline và không gian thử nghiệm

**Làm:**

1. Xác định caller thực tế, Public đang được sử dụng, source revision, implementation được phép thay và các phần *không được thay*; phân biệt source thực chạy với legacy/dead code.
2. Liệt kê boundary phải giữ: signatures, schema, HTTP/SSE, ABI/IPC, serialized data, database, quyền/auth, event identities, process/resource lifecycle, packaging nếu liên quan.
3. Ghi điều kiện và bảo đảm người dùng đã chốt. Đối với phần chưa rõ, ưu tiên kiểm chứng bằng source và executable behavior thay vì hỏi lựa chọn nội bộ.
4. Chạy/bảo tồn baseline ở môi trường có thể tái lập; kiểm kê build/test/runtime và dữ liệu mẫu. Ghi commit SHA, OS/runtime/dependency version, config không bí mật và kết quả test thực sự chạy.
5. Bảo toàn working tree hiện tại và toàn bộ thay đổi chưa commit; không stash/reset/rebase/overwrite của người khác. **A tự tạo branch, checkout vào worktree riêng và kiểm chứng branch/path/trạng thái trước khi gọi B/C**; không chuyển nghĩa vụ chuẩn bị Git cho agent mới. Nếu đã có workspace hợp lệ, A xác minh để tái sử dụng. Chi tiết tại [isolated-test-protocol.md](references/isolated-test-protocol.md).
6. Chốt danh tính và quyền của A/B/C theo **từng đợt**, cách tạo **fresh isolated reproducer/verifier** thực sự, ai giữ oracle/held-out suite và cách khóa knowledge artifact/test-request revisions. Nếu không bảo đảm phân quyền, báo blocker trước khi xác nhận được tính độc lập.
7. **Thực hiện integrity/reconciliation preflight**: phát hiện các record trùng/mâu thuẫn, hash không khớp, hồ sơ thiếu, test PASS gắn nhầm revision hoặc source đã thay đổi. Không lấy registry hoặc file được sửa gần nhất làm nguồn sự thật. Nếu nghiêm trọng, `BLOCKED` cho tới khi được khôi phục bằng chứng.
8. **Dựng Source Dependency DAG có chứng cứ và kiểm toán luật cạnh/cycle**; phân biệt runtime shared-resource graph; đánh dấu phần node/cạnh chưa biết. Xác định Public-slices theo reachable closure và các shared dependencies cần tái sử dụng.
9. **Khóa `ownership_manifest` + `legacy_removal_manifest`:** phân loại `KEEP/TRANSFER/REMOVE/TRANSITION/UNKNOWN`; xác định owner mới, consumer cũ, forbidden edges/capabilities, điểm kết thúc của mọi chuyển tiếp. Không lẫn code có tồn tại với API cần duy trì.

**Đầu ra:** danh mục Public cần chuyển, bảng boundary/constraint, baseline revision, topology test. **Cổng G0:** xác định được đối tượng so sánh và một cách chạy bản gốc đáng tin; nếu không, ghi blocker, không sáng tạo baseline.

### G1 — Lập bản đồ vòng đời từng Public từ trên xuống

Với **mỗi Public-slice**:

1. Đọc hợp đồng Public và call sites. Ghi input/output, precondition/postcondition, error/cause, permissions, effects, event/timing, idempotency.
2. Truy vết **chỉ slice reachable**: Public → Support riêng của Public → Leaf → Shared Leaf → OS/third-party/external boundary. Với mỗi cạnh lưu bằng chứng `file:function/test` và vai trò trong Public contract.
   Xuất `dependency_manifest` với stable node IDs, edge/owner/type, source refs/hash và external boundaries; không mặc định một file tương đương một node hay một Public tương đương một API.
3. Vẽ **state machine**/transition ledger có: trạng thái ban đầu, init/ready, mọi operation và nhánh, pause/resume/cancel nếu có, lỗi/timeout/crash, shutdown/cleanup, restart/recovery, terminal state, tái sử dụng tài nguyên và hành vi sau terminal. Một state có thể có nhiều actor/event cùng lúc.
4. Mỗi transition ghi: trigger/input, điều kiện, state trước/sau, owner, effect, event/receipt, failure branch, cleanup, invariant và vị trí source chứng minh.
5. Ghi rõ thứ tự *happens-before*, các transition hợp lệ/bị từ chối, đồng thời, race, cancellation window, duplicate/retry, resource lifetime, durability boundary và format bytes nếu quan trọng.
6. Tạo test matrix phủ **mỗi state và cạnh quan trọng**, cùng ranh giới kết hợp với Public khác. Những đường không thể tái hiện phải ghi `UNKNOWN`/`BLOCKED` với lý do, không suy đoán.
7. **Tách rõ ledger hợp đồng hợp lệ và ledger legacy phải loại bỏ**; lưu source evidence của legacy để truy nguyên nhưng **không** đưa hành vi `TRANSFER/REMOVE` vào lifecycle *cần tái tạo*. Ghi các route/export/call path/permission/sidecar bị cấm và consumer phải chuyển owner. `UNKNOWN` về trách nhiệm critical thì `BLOCKED`, không tự coi legacy là contract.

**Điều kiện dừng đọc:** mọi hành vi nằm trong contract và mọi invariant cần để giữ nó được liên kết với source/bằng chứng; phần chưa biết được liệt kê minh bạch. **Không được** tự kết luận bản đồ đã đầy đủ chỉ vì đã duyệt hết file.

**Đầu ra:** hồ sơ slice theo [public-slice-template.md](references/public-slice-template.md), dependency map, lifecycle transition ledger, matrix chứng minh.

**Quality check rẻ trước khi gọi agent mới:** lint/validate cấu trúc biên bản; kiểm tra từng claim có nguồn, transition critical có invariant và test, boundary/owner rõ, không có mâu thuẫn, path nguồn còn tồn tại và mỗi unknown được ghi. Đọc lại từ ngữ cảnh biên bản độc lập để tìm chỗ chỉ người viết mới hiểu. **Chưa tốn lượt fresh-agent khi hồ sơ còn thiếu bằng chứng hoặc thiếu các đầu vào tối thiểu.**
**Bắt buộc thêm:** validate dependency DAG (owner/layer/cycle/reachability), mapping transition → evidence node và danh sách shared-runtime interaction cần integration test.

### G2 — Chứng minh bản đồ bằng chạy thực trên Public gốc

1. Viết contract/golden/trace tests **trước** implementation thay thế: happy path, lỗi, validation, auth, event order, effect, ownership, cleanup, concurrency, retry, restart/recovery.
2. **A xuất yêu cầu test baseline; verifier agent mới của đợt** chạy test trên Public gốc. Ghi fixture, dữ liệu đầu vào, pre-state, log/trace, response, post-state, receipts, DB/files, event, cleanup, process state. Giữ timestamp/random/correlation ID nếu contract yêu cầu và so sánh nhân quả. Nếu cần một đợt xác nhận baseline khác, dùng **verifier mới**.
3. Test chuỗi operation có trạng thái, **không chỉ test độc lập từng method**. Áp dụng fault injection theo những cut-point quan trọng: trước/sau ACK, giữa write và receipt, giữa cancel và EOF, giữa allocate và release, v.v. *chỉ khi thực sự liên quan tới Public đó*.
4. Tạo một tập **held-out/đối chứng** không dùng để chỉnh implementation tái tạo, ưu tiên kịch bản race, lỗi, đối thủ input; test thay thế phải vượt qua cả tập này.
5. Mỗi test điền kết quả `BASELINE-PASS/BASELINE-FAIL/NOT-RUN`, liên kết trạng thái/transition. Nếu bản gốc fail, xác định đó là baseline defect hay lỗi môi trường và ghi riêng; **không tự coi behavior mong muốn khác source là tương đương**.
6. A xuất bản **Knowledge Verification Package** (biên bản + mapping chứng cứ + **source_read_map với file/symbol/line range**, public interfaces + phạm vi dependency + tiêu chí nghiệm thu + lệnh kiểm tra) và **Test Request** có `round_id`, khóa commit/hash trước khi B/verifier bắt đầu. B được đọc source thực tế theo bản đồ; verifier mới của đợt chạy held-out tests và baseline oracle đã khóa; A không thay expected outcome sau khi thấy kết quả. Dấu vết revision/hash phải đủ xác minh B đã dùng đúng tài liệu và repo.
7. Dùng dependency DAG để **tham chiếu chứng cứ primitive còn hiệu lực** thay vì kiểm lại mù quáng; không dùng chứng cứ cached nếu source/contract/fixture hash đã đổi. Bảo toàn các test hành vi của Public và interaction graph dù primitive đã PASS.
8. **Tách baseline oracle hai miền:** giữ golden/differential tests cho `KEEP`; với `TRANSFER/REMOVE`, chỉ ghi hành vi cũ như diagnostic evidence và chuẩn bị negative architecture tests cho replacement. Không dùng test cũ bảo vệ legacy làm lý do fail Public mới; không đổi/che dấu expected của các contract `KEEP`.

**Cổng G2:** có baseline thực thi và đủ coverage cho các invariant quyết định; lỗ hổng nghiêm trọng chặn claim “đã hiểu đầy đủ”.

### G3 — **Kiểm chứng tái tạo Public từ tài liệu + repository cùng ngôn ngữ**

Đây là **cổng kiểm chứng giá trị của tài liệu hướng dẫn đọc source + khả năng tái tạo đúng hành vi trên repo thật**, không phải phép thử code từ số 0 hoặc thử giấu source gốc. **A giữ vai trò người viết/đánh giá; không trực tiếp implementation B.**

1. **Kiểm toán biên bản và index ngay trước khi giao.** Nếu thiếu/mâu thuẫn/stale về contract hoặc chứng cứ, phục hồi theo Knowledge Reconciliation & Recovery. **A tự tạo/checkout và xác minh branch/worktree dành cho B trước khi spawn**, không giao B tự lo Git. Phát hành **source_read_map** có đường dẫn tới implementation Public gốc, các declaration, caller và dependency cần đọc, symbol/line-range, revision/hash, owner, lý do và ranh giới dừng; agent B đọc trực tiếp repo được phép. Ghi ID phiên, revision/hash tri thức, source baseline và worktree riêng; **không đánh BLOCKED vì B đọc được source gốc**.
   Package của B lấy từ reachable subgraph và dependency manifest đã khóa; không biến việc được đọc source thành chỉ thị port toàn bộ legacy hay lén thay các Public ngoài slice. Hidden test/expected của C vẫn phải tách biệt.
2. B **viết replacement Public bằng đúng ngôn ngữ/runtime nguồn** (ví dụ TS → TS) dựa trên *tài liệu, code nguồn ở các điểm đọc đã công bố, contract của `KEEP` và forbidden-edges manifest*. Được dùng implementation gốc để hiểu thuật toán, hành vi và side effects; **không tái tạo `TRANSFER/REMOVE`**, không dùng proxy/delegation sang source gốc để giả tương đương, không copy nguyên legacy trái owner. Ghi những chỗ tài liệu thiếu/chưa khớp source.
3. B được tái sử dụng các **Leaf/primitive nguồn không thuộc phần cần tái tạo** khi owner/contract cho phép; ghi giới hạn chứng cứ. Với Support thuộc Public, phải tái tạo đúng ownership nếu nó che giấu orchestration cần chứng minh.
4. B thay đúng **một Public** ở boundary `KEEP`. Giữ caller, declarations, các Public khác và integration contract **còn hợp lệ** không đổi. Nếu loại bỏ API cũ đòi hỏi di chuyển consumer, thực hiện trong **migration step đã khai báo và kiểm chứng riêng**, không sửa ngầm caller/test/schema để giả vờ parity. `TRANSFER/REMOVE` không được giữ chỉ để test cũ xanh.
5. **A phát hành yêu cầu kiểm thử** đã khóa và giao cho **verifier agent C mới của chính đợt này**. C chạy baseline vs B với suite `KEEP` đã khóa ở G2, held-out tests, fault/concurrency scenarios, **negative architecture tests** và **substitution integration** với caller thật. So output/error, trace, trạng thái, side effects, persistence, resource cleanup của contract hợp lệ và kiểm chứng không còn đường `TRANSFER/REMOVE` trong B; xuất test command, revision, exit status, fixture hash, trace và first divergence. A phải kiểm tra bằng chứng, không chỉ tin lời C/B.
6. Nếu fail, A phân loại **(a) tài liệu/điểm đọc thiếu hoặc sai; (b) B hiểu sai contract/source; (c) lỗi code B; (d) oracle/test/môi trường sai** từ bằng chứng. Nếu tài liệu chưa đạt, A phát hành revision/hash mới kèm điểm đọc cập nhật, giao **reproducer mới**. **Mỗi đợt đánh giá chính thức dùng verifier độc lập mới**, không gọi C cũ sửa expected/test để cứu B. Không tự sửa expected output baseline; không cung cấp hidden held-out fixtures cho B trước khi khóa kết quả.
7. Gate chỉ được đóng khi **tài liệu + các điểm đọc repo đủ để B tái tạo Public tương đương theo phạm vi critical**; không cần chứng minh người triển khai chưa bao giờ được đọc source. PASS không suy ra mọi input/lịch chạy đều đã được chứng minh; ghi coverage và unknown.

**Cổng G3:** chỉ PASS nếu (1) tài liệu/**source_read_map** và revision của source được khóa, các điểm đọc đủ cho Public-slice; (2) Test Request/suite/fixture có revision/hash và **verifier độc lập** giữ held-out; (3) Public replacement thực thi **không delegate/proxy/fallback sang implementation gốc**, dù B được quyền đọc source lúc triển khai; (4) differential/held-out/substitution critical cho `KEEP` **và negative checks cho `TRANSFER/REMOVE`** đều PASS trên replacement thật; (5) build/typecheck và các lệnh nghiệm thu bắt buộc PASS, không sửa caller/test để cứu implementation; (6) evidence/trace đủ tái chạy. **Không yêu cầu deny-read ACL đối với source gốc**. Nếu FAIL/BLOCKED về hành vi, code hoặc chứng cứ: không dùng làm cơ sở port Rust cho Public này. Không tuyên bố `COMPLETE` vì test unit riêng PASS.

**Giá trị riêng của G3:** loại biến số khác ngôn ngữ/FFI/runtime; kiểm tra tài liệu và **điểm đọc repo** có dẫn người triển khai đến đúng hành vi/ownership hay không, đồng thời kiểm tra khả năng thay Public mà không giữ dependency/nghiệp vụ legacy sai. **Độc lập là kết luận của verifier và test, không phải khả năng đọc source của implementer**.

### G4 — Triển khai bằng ngôn ngữ đích

Chỉ sau khi Public-slice đạt G3 (trừ khi người dùng chủ động miễn cổng và chấp nhận giới hạn chứng cứ, phải ghi rõ).

1. Chọn implementation Rust/ngôn ngữ đích theo **trách nhiệm và invariant `KEEP` của owner chính thức**, không cần giống class/module/callback/queue của nguồn. **Không mang legacy thừa/sai ownership sang ngôn ngữ đích** dù mã nguồn hoặc test cũ vẫn tồn tại.
2. Giữ nguyên mọi public contract và boundary/constraint **còn hợp lệ** chốt ở G0. Không thêm retry, fallback, fake completion, đổi policy/owner/lifecycle, đổi idempotency hoặc serialization. Loại `TRANSFER/REMOVE` khỏi code, export, route, config, grant và build graph đích; lập kế hoạch migrate consumer/dữ liệu nếu chúng còn phụ thuộc.
3. Làm trên branch/worktree đích độc lập, không thay Public khác; chọn adapter ở boundary hợp lệ khi cần. Không thêm sidecar nguồn nếu mục tiêu là loại runtime nguồn.
4. Viết unit/property tests cho invariant nội bộ và dùng lại toàn bộ fixture G2/G3; compile/typecheck không phải bằng chứng parity.

**Cổng G4:** target đã build, có đường gọi Public `KEEP` thật, test slice và kiểm toán không chứa legacy `TRANSFER/REMOVE`; `NOT-RUN` và test fail vẫn được báo trung thực.

### G5 — Differential verification ba bản và thử thay trong hệ thống

Chạy cùng kịch bản **hợp đồng `KEEP`** trên **ba đường triển khai**: (A) Public gốc, (B) Public tái tạo cùng ngôn ngữ, (C) Public ngôn ngữ đích. Những hành vi `TRANSFER/REMOVE` của A là lịch sử để phân tích, **không phải oracle parity** của B/C.

- So sánh dưới góc nhìn caller: input acceptance, output/error, event ordering, transition/state, side effects, persistence/receipts, cleanup, retry/cancel/race, restart.
- Giữ môi trường và state đầu vào tương đương; không dùng chung database/buffer/process đang ghi; theo [isolated-test-protocol.md](references/isolated-test-protocol.md).
- Chỉ normalize nondeterminism khi contract cho phép và phép normalize **không xóa identity, thứ tự, loại lỗi, side effect hoặc sai lệch bảo mật**. So byte-for-byte ở nơi canonical bytes/hash/wire là một phần contract.
- A phát hành yêu cầu kiểm chứng target cho **verifier agent mới của mỗi đợt G5**; verifier đó chạy target **thay đúng một Public** trong caller/system thực còn các phần khác không đổi; sau đó mới thử thay nhiều Public. Test harness tự động có thể tái sử dụng, verifier agent thì không.
- Nếu source/primitive/contract đổi giữa hai đợt, **tính reverse dependency impact set** và mở rộng sang shared-state/caller-composition tests liên quan; chỉ dùng evidence cached khi fingerprint phù hợp. A ghi lý do chọn/chừa test trong Test Request.
- Ghi first divergence và phân loại: (A↔B) lỗi hiểu/hợp đồng/tái tạo; (B↔C) lỗi đặc thù target; isolated PASS nhưng integrated FAIL là lỗi composition/shared state/boundary.
- Chạy **Negative Architecture Verification** trên B và C: static symbol/import/export/route/permission/config scans, runtime forbidden endpoint/RPC/registration checks và integration không còn fallback/sidecar/owner cũ. Không cho lỗi xóa nhầm `KEEP` bị che bằng cách bỏ test.

**Cổng G5:** mọi kiểm thử critical differential/substitution **cho contract `KEEP`** và mọi negative architecture checks **cho `TRANSFER/REMOVE`** đều qua; không bỏ ca khó bằng cách disable test, mock giả, đổi expected `KEEP` baseline hoặc thêm cơ chế fallback không được phép.

### G6 — Full integration, nghiệm thu từng Public và cutover

1. Sau khi từng Public đạt G3 + G5, A xuất yêu cầu nghiệm thu G6 và **giao cho verifier mới cho đợt này** chạy full workflow qua những public boundary thật và các shared resources/Native/DB/OS mà nhiệm vụ yêu cầu giữ.
2. Kiểm chứng startup, steady state, concurrent load, shutdown, crash/restart, legacy persisted data, packaging/launch và rollback khi áp dụng.
3. Lưu artifacts và lệnh tái chạy; giữ baseline oracle cho đến khi cutover đạt đủ gate. Không tự xóa source gốc/branch test hoặc thay entrypoint production ngoài phạm vi đã được giao.
4. Ghi rõ mỗi Public đạt/chưa đạt cổng nào, lỗi chưa giải quyết, coverage và những giới hạn không thể kiểm chứng. **Audit trạng thái registry, đường dẫn, hash và tính hiện hành của evidence trước khi nghiệm thu**. Không gọi toàn hệ thống là tương đương nếu bất kỳ đường critical nào còn chưa chứng minh.
5. Thực hiện **change-impact audit trên Source DAG + Runtime Interaction Graph**: mỗi PASS đang được viện dẫn phải có dependency fingerprints hợp lệ và mọi integration boundary bị ảnh hưởng đã được kiểm. Lưu impact manifest để các phiên sau không phải kiểm lại vô căn cứ.
6. **Ownership Cleanup Gate bắt buộc:** xác minh consumer cũ đã chuyển sang owner đúng, không còn runtime/code path, quyền, export/handler/sidecar/fallback và test chỉ bảo vệ legacy sai trách nhiệm; kiểm tra dữ liệu cũ được migrate hoặc bảo toàn theo contract. Mọi `TRANSITION` còn sống ngoài điều kiện kết thúc đã chốt ⇒ `BLOCKED`, không `COMPLETE`.

**Hoàn thành =** có bằng chứng hiểu Public + tái tạo cùng ngôn ngữ + parity **hợp đồng còn hợp lệ** của ngôn ngữ đích + **loại bỏ thực sự legacy sai ownership** + full integration theo scope. Các test không thể chứng minh tuyệt đối mọi lịch chạy; dùng coverage, fault injection, property/model checking hoặc formal proof nơi cần, và nêu rõ giới hạn.

## Cấu trúc artifact và dấu vết bắt buộc

Mỗi Public/capability có một hồ sơ từ [public-slice-template.md](references/public-slice-template.md) ghi:

- Source revision, owner/caller, scope/constraint/boundary.
- Dependency slice và các shared resources/owner; nguồn chứng cứ từng cạnh.
- Lifecycle states, transition, invariant, error/recovery/cleanup với source refs.
- Test IDs và matrix **baseline → same-language → target → substitution → integration**; expected, actual, trace và artifact path.
- Branch/worktree + commit của ba implementation, cùng test harness/revision.
- **Mỗi round:** Knowledge package revision/hash, **source-read-map + source revision/hash**, test request revision/hash do A xuất bản, reproducer/verifier agent IDs **mới**, bằng chứng quyền sửa/worktree và hidden held-out độc lập (không cần deny-read source), command/exit/trace và kết luận A dựa trên artifacts.
- Registry/manifest với stable ID, provenance, quan hệ `supersedes`, trạng thái hiện hành theo revision, kiểm tra integrity, báo cáo reconciliation và lịch sử sửa có thể hoàn tác.
- Source Dependency DAG manifest, Knowledge/Verification provenance edges và Runtime Interaction Graph riêng; reverse impact set với căn cứ include/exclude từng slice/test.
- `ownership_manifest`, `legacy_removal_manifest`, consumer migration plan, forbidden edges, negative test IDs và chứng cứ loại bỏ code/routes/permissions/config/sidecars.
- Kết quả cổng G0–G6: `PASS`, `FAIL`, `BLOCKED`, `NOT RUN` và giới hạn.
- Mọi divergence, nguyên nhân, sửa bản đồ/test, lần chạy lại và kết quả cuối.

Nếu cần test branch chi tiết, dùng [isolated-test-protocol.md](references/isolated-test-protocol.md). Nếu hồ sơ/index lộn xộn, dùng [knowledge-reconciliation-recovery.md](references/knowledge-reconciliation-recovery.md) **trước khi sử dụng tri thức hoặc nghiệm thu**. Sau mỗi lát cắt, cập nhật hồ sơ ngay để có thể tiếp tục ở phiên khác mà không suy đoán.

## Quy tắc không được vi phạm

- **ZERO POLLING — cấm tuyệt đối tồn tại cơ chế polling** ở mọi lớp và mọi đường thực thi trong phạm vi replacement/target, kể cả bounded polling, legacy, fallback và code dormant. Phải loại bỏ tận gốc bằng event-driven contract tại owner; kiểm chứng sự vắng mặt theo ZERO POLLING trước khi chấm PASS.
- **Không viết Rust trước rồi tìm cách giải thích hành vi sau** khi G3 còn thất bại.
- **Không port mã legacy sai ownership hoặc tạo proxy/fallback giữ đường cũ** chỉ để parity với bản nguồn hay làm test cũ xanh.
- **Không biến nghĩa vụ tương thích ngược thành quyền sở hữu vĩnh viễn**; nếu chưa thể chuyển consumer, phải có kế hoạch tháo bỏ và để `BLOCKED` tại gate hoàn tất.
- **Không xóa tùy tiện contract `KEEP`, consumer hoặc persistent data**: phân loại và chuyển trách nhiệm/consumer trước, chứng minh cả behavior đúng lẫn đường cũ đã biến mất.
- **Không tái tạo bằng wrapper/copy-through**: việc test qua khi vẫn gọi Public gốc không chứng minh đã hiểu nó.
- **Không dùng agent phân tích để tự chứng minh biên bản, không tái sử dụng agent tái tạo sau khi sửa biên bản, không tái sử dụng verifier ở bất cứ đợt kiểm mới nào**; mỗi lần thử revision mới phải có fresh reproducer và fresh verifier thực sự.
- **Không spawn agent triển khai để nó tự lo tạo branch/checkout/worktree**: A phải chuẩn bị và xác minh môi trường Git cùng phạm vi được phép **trước khi** bàn giao; agent nhận việc chỉ làm đúng role đã giao.
- **Không cấm đọc source gốc để giả lập thử nghiệm từ số 0**: agent được đọc source và repo ở các điểm tài liệu hướng dẫn; chỉ private held-out/expected và tài nguyên mutable của verifier phải được bảo vệ. Quyền đọc source không làm G3 `BLOCKED`; runtime proxy/fallback sang source gốc hoặc sửa oracle/held-out để cứu code vẫn bị cấm.
- **Không chấm PASS theo tự báo cáo của agent**: Gatekeeper phải xem revision/hash, test commands, exit codes, fixtures, trace, coverage và first divergence.
- **Không vượt Public isolation** chỉ vì muốn đọc tất cả implementation; xử lý composition ở caller/owner.
- **Không đổi contract/production/test baseline** vì bản mới chưa khớp; muốn đổi semantic cần nhiệm vụ migration contract riêng.
- **Không nhận một trace thành công là đủ**: luôn xét nhánh lỗi, transition, concurrency, cleanup và dữ liệu đã tồn tại.
- **Không giả định Public độc lập về state** chỉ vì độc lập về import.
- **Không xóa/sửa trái phép working tree, data hay branch khác** khi dựng test worktree; không ghi chung mutable test fixtures.
- **Không báo PASS nếu chưa thực sự chạy**. Việc hiểu sâu vẫn có thể sai; chứng minh tái tạo là bằng chứng thực nghiệm mạnh, không phải chứng minh toán học tuyệt đối.
- **Không xem đường dẫn, timestamp, registry hoặc bản mới nhất là bằng chứng đúng**; không kế thừa PASS cho revision mới hoặc source đã đổi mà chưa có kiểm chứng phù hợp.
- **Không tách quy trình khỏi Source DAG**: không phân slice, phát gói tri thức, tính test scope, reuse evidence hoặc nghiệm thu bằng cảm tính mà không có graph/owner/reachability/impact manifest.
- **Không ép runtime interaction thành DAG** hoặc lấy tính phi chu trình của imports làm chứng cứ không có race, shared state hay behavior khác biệt.
- **Không xóa lịch sử để làm đẹp tài liệu**: bảo toàn bản gốc, evidence và trạng thái FAIL; nếu conflict/missing-evidence thì đánh dấu trung thực, sửa theo quy trình phục hồi có diff và kiểm tra sau sửa.
