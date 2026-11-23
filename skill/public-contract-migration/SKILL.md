---
name: public-contract-migration
description: Migration Public API gắn với DAG Public/Support Public/Leaf/Shared Leaf, owner duy nhất và loại bỏ legacy sai trách nhiệm. Đóng phạm vi bằng dependency graph, giữ contract hợp lệ nhưng không tái tạo mã bẩn/đường cũ thừa; dùng evidence graph, fresh reproducer/verifier, negative architecture verification, incremental checks và recovery để nghiệm thu.
---

# Public Contract Migration — Proof-Gated, Isolated Public Replacement

## Mục đích và quy tắc nền

**Đích đến:** thay implementation nhưng giữ **các hợp đồng còn hợp lệ theo ownership đã chốt** mà caller, hệ thống tích hợp và các boundary có thể quan sát được. Đầu vào/đầu ra đúng là **cần**, nhưng chưa **đủ**: phải giữ error, event, thứ tự nhân quả, side effect, persistence, ownership, lifecycle, concurrency, retry/cancel/cleanup và recovery **trong phạm vi trách nhiệm chính thức**.

**Không dịch file sang file, không port legacy mặc định.** Phân tích implementation cũ để rút ra và thử nghiệm **hợp đồng hợp lệ**, đồng thời phát hiện code/đường gọi/trách nhiệm thừa hoặc thuộc owner khác. Chọn cấu trúc implementation đích độc lập; chỉ giữ chi tiết nội bộ khi đó là ràng buộc đã chốt, boundary thực tế (ABI/IPC/wire/file/schema), hoặc điều kiện bắt buộc để bảo toàn **hành vi còn thuộc scope**. Bản Public đích nhỏ hơn nguồn vẫn có thể đúng và được ưu tiên nếu loại bỏ được legacy không hợp lệ.

**Bốn nhóm chứng cứ, không được đánh đồng:**

1. **Source-grounded knowledge proof:** biên bản vòng đời và bất biến được đối chiếu source và test baseline, với khoảng trống được khai báo.
2. **Knowledge transfer proof:** agent **mới, ngữ cảnh sạch**, chỉ có biên bản đã khóa và interface/dependency được phép, có thể dùng biên bản để tự tái tạo Public.
3. **Same-language substitution proof:** bản tái tạo cùng ngôn ngữ thực sự thay được Public gốc dưới differential, held-out và integration tests độc lập.
4. **Migration proof:** bản ngôn ngữ đích giữ tương đương hành vi và vượt qua phép thử tích hợp/cutover.

Không gọi một nhóm chứng cứ là nhóm khác. **Nếu chưa qua thử chuyển giao tri thức và same-language substitution độc lập, không tuyên bố biên bản đủ để tái tạo hoặc đã nắm đầy đủ vòng đời.** Không chuyển sang port sản xuất của Public đó dựa trên một biên bản chưa đạt cổng. Nếu không có hạ tầng tạo ngữ cảnh sạch/giới hạn quyền, ghi `BLOCKED` cho kiểm chứng độc lập; không thay bằng lời nhắc “đừng đọc source”.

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
- **Đóng gói riêng từng Public:** Knowledge Package phải chứa `dependency_manifest` (node/edge IDs, loại cạnh, owner, source refs/hash, bằng chứng có thể tái dùng, các external boundaries) và một danh sách shared-resource/composition interactions tách biệt. Fresh reproducer chỉ nhận subgraph/interface cần thiết, không nhận toàn repo hay source implementation Public gốc.
- **Tính impact trước khi chạy lại:** khi một node/contract/evidence thay đổi, đi theo **reverse dependency edges** tìm Public-slices bị ảnh hưởng; tiếp theo mở rộng sang interaction/integration tests liên quan. Đánh dấu `STALE` **theo phạm vi**, không xóa PASS lịch sử, không mặc định kiểm lại toàn repository. Kiểm tra cả thay đổi ngầm của boundary, fixture và source revision.
- **Khôi phục bằng đồ thị:** nếu tài liệu/index lộn xộn, tái dựng node/edge/provenance từ manifests, Git và test artifacts; báo cạnh/owner/hash thiếu hoặc mâu thuẫn. Không suy đoán node current theo tên file/timestamp, không tự nối cạnh chỉ vì hai file giống tên.

**Gate kiến trúc:** không phát Knowledge Package hay xác nhận `PASS` khi thiếu dependency closure của slice, không rõ owner của cạnh quan trọng, vòng dependency vi phạm luật repo, hoặc impact của thay đổi chưa được xác định. Ghi `UNKNOWN/BLOCKED` rồi làm rõ bằng source và phép thử. **DAG chỉ hỗ trợ kiểm chứng có phạm vi; không tự nó chứng minh behavioral parity.**

## Contract Preservation + Ownership Enforcement + Legacy Elimination — ràng buộc xuyên suốt

**Kiểm chứng tương đương hành vi không phải bảo tồn mọi hành vi lịch sử.** Việc một hàm/endpoint từng chạy hoặc có test PASS không khiến nó trở thành trách nhiệm hợp lệ. **Owner chính thức là tiêu chuẩn chọn phạm vi**, dựa trên contract/thiết kế đã chốt và consumer thực, không dựa vào code còn tồn tại. Đọc [ownership-cleanup-verification.md](references/ownership-cleanup-verification.md) trước khi lập baseline, xuất biên bản hoặc port.

- **Phân loại mọi capability và đường thực thi:** `KEEP` (contract hợp lệ thuộc Public này), `TRANSFER` (owner khác đã được chỉ định), `REMOVE` (dead/obsolete/duplicate/sai ownership), `TRANSITION` (consumer thực vẫn phụ thuộc, cần kế hoạch chuyển tiếp có điều kiện kết thúc), hoặc `UNKNOWN/BLOCKED` (chưa đủ chứng cứ). Ghi owner, consumer, source/call-site evidence, trạng thái migration và phép thử tương ứng trong `ownership_manifest`.
- **Một trách nhiệm, một owner có thẩm quyền:** nếu A sở hữu lifecycle Model và B không cần quản lý Model để vận hành, B không được giữ implementation, API quản trị, route/RPC reverse, grant/permission, config, fallback hay compatibility shim của chức năng đó chỉ vì trước kia đã có. Consumer còn phụ thuộc phải được điều hướng sang contract của A và kiểm chứng, **không biến B thành owner thứ hai**.
- **Legacy được khảo sát để loại bỏ, không giao tái tạo:** baseline cũ có thể là evidence của hành vi lịch sử; các hành vi `TRANSFER/REMOVE` **không** được đưa vào Knowledge Package như requirement của B hoặc fixture parity bắt buộc. Giữ chứng cứ khảo sát cũ trong audit/history; test contract hợp lệ so A/B/C, còn legacy thuộc **negative checks** về sự vắng mặt ở B/C.
- **Không viện cớ compatibility để giữ mãi:** trạng thái `TRANSITION` chỉ chấp nhận khi có consumer và deadline/exit condition rõ, owner chịu trách nhiệm, đường chuyển consumer, test và quyết định tháo bỏ; adapter (nếu thực sự cần) chỉ ở boundary được phê duyệt, không mang orchestration/state/permission của owner cũ. **Nếu đường cũ còn sống khi nhiệm vụ yêu cầu tách hoàn toàn, G6 = BLOCKED, không COMPLETE**.
- **Negative Architecture Verification:** ngoài chứng minh đường hợp lệ hoạt động, phải chứng minh đường bị cấm đã biến mất: source/runtime registrations, exports, imports, RPC/HTTP handlers, config/flags, granted permissions, process startup, sidecars, tests chỉ bảo vệ legacy, fallback và data access trái owner. Dùng static search + build/export/route inspection + runtime negative tests + integration. Không xóa history/baseline evidence hay dữ liệu persistent khi chưa có phương án migrate.
- **DAG phải phản ánh kiến trúc đích:** ghi `forbidden_edges` và `removed_capabilities` cạnh `allowed_edges`. Source DAG gốc có thể chứa legacy để điều tra; **Target DAG không được tái tạo chúng**. Việc giữ lại một cạnh sai ownership dù không được gọi trong happy path vẫn là architectural defect.

**Ownership Cleanup Gate (áp dụng trong G0–G6):** chỉ nhận `PASS` khi có căn cứ rõ về owner/contract hợp lệ, consumer legacy được chuyển, các đường bị cấm không còn truy cập/thực thi được và tests chứng minh cả **positive behavior + negative architecture**. Không tự xóa public contract còn consumer; trước tiên giải quyết chuyển owner/consumer hợp lệ, nếu không thể thì `BLOCKED`, **không dùng điều đó để bình thường hóa legacy vĩnh viễn**.

## Phân vai và sự độc lập của bằng chứng

Tách **trách nhiệm**, **ngữ cảnh** và **quyền truy cập**, không chỉ đặt tên agent khác nhau:

| Vai trò | Được làm | Không được làm để tự chứng nhận |
| --- | --- | --- |
| **A — Knowledge Author / Gatekeeper / Test Requester** | Đọc Public gốc, lập bản đồ, **xuất bản biên bản và phát hành yêu cầu kiểm thử** với tiêu chí, phạm vi, oracle và artifacts bắt buộc; kiểm tra kết quả độc lập để quyết định gate | Không tự implementation bản tái tạo rồi lấy đó chứng minh biên bản của mình; không tự đóng vai verifier hoặc chấm PASS từ lời báo cáo |
| **B — Fresh Reproducer** | Nhận **duy nhất biên bản đã khóa**, public contracts và dependency/leaf được cho phép; viết Public mới cùng ngôn ngữ trên branch riêng | Không được xem implementation Public gốc, ngữ cảnh/hội thoại của A, held-out fixtures, lời giải hay code tái tạo cũ |
| **C — Independent Verifier** | Có quyền chạy oracle gốc, differential/held-out/substitution tests; giữ bí mật held-out, xuất trace và kết quả gắn revision | Không viết lời giải cho B, không chuyển source gốc/đáp án cho B; không xác nhận dựa trên báo cáo không thể kiểm tra |

**Tách biệt thật:** B phải là agent instance mới **không có history, memory, summaries, scratchpad hay công việc trước đó về Public**. Không gọi lại A để đóng vai B, không gọi lại B sau thất bại để kiểm chứng bản biên bản đã sửa. Agent C phải độc lập với B và không dùng cùng context thực hiện implementation. **Mỗi đợt kiểm thử/xác nhận phải tạo một verifier agent mới**, không gọi lại C hoặc một verifier của đợt trước. Một session mới của agent cũ chưa chắc là ngữ cảnh sạch; nếu không thể xác minh, ghi `BLOCKED`.

**Quyền truy cập phải được thi hành bằng môi trường:** cấp B một checkout/package chỉ có public interface, biên bản, những leaf/dependency được phép và test công khai; **không mount** implementation Public gốc, private tests, bộ nhớ/summary của A. Bản gốc và held-out tests nằm trong sandbox/worktree của C; không chỉ dựa vào prompt cấm đọc. Nếu cần leaf nguồn, cung cấp đúng leaf/contract được phép mà không kéo theo Public gốc; ghi rõ mức độ tái sử dụng.

**Bản ghi tri thức là một artifact có provenance:** khóa revision/hash trước khi giao B, ghi nguồn và giới hạn của từng khẳng định, mapping invariant → transition → test, cách tái chạy, owner của state và boundary; tách những *giả thuyết* chưa kiểm chứng khỏi *hành vi đã quan sát*. Biên bản phải tự đủ để người mới sử dụng, không viện đến lời giải thích từ A hoặc lịch sử chat.

**Quy tắc từng đợt không tái sử dụng agent:** nếu biên bản chưa đạt, **A cập nhật và xuất bản revision/hash mới; mỗi revision sửa sau FAIL/BLOCKED phải giao cho một reproducer agent mới hoàn toàn**, nhận biên bản mới mà không thấy lần thất bại/hội thoại của B cũ trừ các yêu cầu đã được ghi chính thức vào biên bản. **A đồng thời phát hành yêu cầu kiểm thử mới; mỗi đợt kiểm thử, kể cả chạy lại cùng revision sau khi sửa implementation, phải do một verifier agent mới tiếp nhận và đánh giá.** Có thể dùng lại *chương trình test/oracle tự động đã khóa* để so sánh công bằng, nhưng **không dùng lại ngữ cảnh của verifier C cũ**. A được tiếp tục giữ vai trò Knowledge Author/Gatekeeper xuyên suốt để quản lý lịch sử chứng cứ, nhưng không được thay thế các agent độc lập.

**Protocol đợt kiểm chứng:** A ghi `round_id`, `knowledge_revision/hash`, `reproducer_agent_id`, `verifier_agent_id`, `test_request_revision/hash`, fixture/test-suite hash, quyền truy cập hiệu lực và kết quả. Mỗi yêu cầu kiểm thử do A xuất trước khi verifier chạy phải nêu rõ **Public-slice, baseline, phép thử bắt buộc, tiêu chí PASS/FAIL/BLOCKED, yêu cầu trace/exit code/first divergence**; không tự thêm tiêu chí để hợp thức hóa kết quả. **Một verifier = một đợt kiểm**; nếu cần kiểm lại sau sửa lỗi hoặc phát hành biên bản mới, khởi tạo verifier khác, không nối tiếp phiên của verifier cũ.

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
5. Bảo toàn working tree hiện tại và toàn bộ thay đổi chưa commit; không stash/reset/rebase/overwrite của người khác. Tạo branch + worktree thử nghiệm biệt lập cho source gốc và bản tái tạo, nếu có khả năng; chi tiết tại [isolated-test-protocol.md](references/isolated-test-protocol.md).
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
6. A xuất bản **Knowledge Verification Package** (biên bản + mapping chứng cứ + public interfaces + phạm vi dependency + tiêu chí nghiệm thu + lệnh kiểm tra) và **Test Request** có `round_id`, khóa commit/hash trước khi B/verifier bắt đầu. Verifier mới của đợt được quyền chạy bộ held-out tests và baseline oracle đã khóa; A không thay expected outcome sau khi thấy kết quả. Dấu vết revision/hash phải đủ xác minh B thực sự nhận đúng gói đã khóa.
7. Dùng dependency DAG để **tham chiếu chứng cứ primitive còn hiệu lực** thay vì kiểm lại mù quáng; không dùng chứng cứ cached nếu source/contract/fixture hash đã đổi. Bảo toàn các test hành vi của Public và interaction graph dù primitive đã PASS.
8. **Tách baseline oracle hai miền:** giữ golden/differential tests cho `KEEP`; với `TRANSFER/REMOVE`, chỉ ghi hành vi cũ như diagnostic evidence và chuẩn bị negative architecture tests cho replacement. Không dùng test cũ bảo vệ legacy làm lý do fail Public mới; không đổi/che dấu expected của các contract `KEEP`.

**Cổng G2:** có baseline thực thi và đủ coverage cho các invariant quyết định; lỗ hổng nghiêm trọng chặn claim “đã hiểu đầy đủ”.

### G3 — **Kiểm chứng chuyển giao tri thức bằng agent sạch và tái tạo Public cùng ngôn ngữ**

Đây là **cổng kiểm chứng giá trị của biên bản và khả năng tái tạo độc lập**, không phải bước port ngôn ngữ. **A giữ vai trò người viết/đánh giá; không trực tiếp implementation B.**

1. **Kiểm toán biên bản và index ngay trước khi giao.** Nếu thiếu/mâu thuẫn/stale về contract hoặc chứng cứ, phục hồi theo Knowledge Reconciliation & Recovery; không giao nhầm biên bản cũ như bản đã PASS. Sau đó khởi tạo **B là agent chưa từng tham gia Public này**, với ngữ cảnh sạch và quyền đọc bị giới hạn ở biên bản đã khóa, public interface/dependency cho phép. Ghi ID phiên, quyền truy cập, revision/hash gói tri thức và worktree riêng; nếu không thể bảo đảm, `BLOCKED`, không tuyên bố độc lập.
   Package của B phải được **trích từ subgraph reachable và dependency manifest đã khóa**, chỉ chứa tri thức, interfaces và các dependency được phép; không để quá trình trích xuất vô tình lộ source gốc, Public khác hoặc private held-out tests.
2. B **tự viết Public mới bằng đúng ngôn ngữ/runtime nguồn** (ví dụ TS → TS) dựa trên *biên bản của `KEEP` và forbidden-edges manifest*, không dựa trên implementation gốc hoặc lời nhắc riêng của A. **Không tái tạo `TRANSFER/REMOVE`**, copy Public gốc, gọi ngược/delegate sang Public gốc, tạo proxy/fallback làm test “xanh” giả.
3. B được tái sử dụng các **Leaf/primitive nguồn không thuộc phần cần tái tạo** chỉ khi gói cấp phát cho phép; ghi giới hạn chứng cứ. Với Support thuộc Public, phải tái tạo nếu nó che giấu orchestration cần chứng minh.
4. B thay đúng **một Public** ở boundary `KEEP`. Giữ caller, declarations, các Public khác và integration contract **còn hợp lệ** không đổi. Nếu loại bỏ API cũ đòi hỏi di chuyển consumer, thực hiện trong **migration step đã khai báo và kiểm chứng riêng**, không sửa ngầm caller/test/schema để giả vờ parity. `TRANSFER/REMOVE` không được giữ chỉ để test cũ xanh.
5. **A phát hành yêu cầu kiểm thử** đã khóa và giao cho **verifier agent C mới của chính đợt này**. C chạy baseline vs B với suite `KEEP` đã khóa ở G2, held-out tests, fault/concurrency scenarios, **negative architecture tests** và **substitution integration** với caller thật. So output/error, trace, trạng thái, side effects, persistence, resource cleanup của contract hợp lệ và kiểm chứng không còn đường `TRANSFER/REMOVE` trong B; xuất test command, revision, exit status, fixture hash, trace và first divergence. A phải kiểm tra bằng chứng, không chỉ tin lời C/B.
6. Nếu fail, A phân loại **(a) biên bản sai/thiếu; (b) B hiểu sai dù biên bản đủ; (c) lỗi code B; (d) oracle/test/môi trường sai** từ bằng chứng. **Mỗi lần biên bản chưa đạt được cập nhật: A phát hành revision/hash mới → một reproducer agent D mới → một verifier agent E mới.** Nếu chỉ sửa code B hay môi trường mà cần kiểm lại cùng biên bản, **vẫn phải tạo verifier mới cho đợt kiểm mới**, không gọi lại C. Không tự sửa expected output baseline; không cung cấp held-out fixtures cho D.
7. Gate chỉ được đóng khi **biên bản tự đủ cho B/D trong context sạch** để tạo Public tương đương theo phạm vi critical. PASS không suy ra mọi input/lịch chạy đều đã được chứng minh; ghi coverage và unknown.

**Cổng G3:** chỉ PASS nếu (1) chứng minh được ngữ cảnh/quyền độc lập **của cả reproducer lẫn verifier mới ở từng đợt**; (2) gói tri thức và yêu cầu test được khóa/version hóa; (3) Public B/D không phụ thuộc implementation Public gốc; (4) differential/held-out/substitution critical cho `KEEP` **và negative checks cho `TRANSFER/REMOVE`** đều PASS với artifacts có thể tái chạy; (5) không có agent tái tạo/verifier cũ được tái sử dụng để tự xác nhận lần thử mới. Nếu FAIL/BLOCKED: chưa chứng minh biên bản đủ giá trị để chuyển giao; **không dùng đó làm cơ sở để port Public này sang Rust/ngôn ngữ đích**. Không tuyên bố `COMPLETE` vì test unit riêng PASS.

**Giá trị riêng của G3:** loại biến số khác ngôn ngữ/FFI/runtime, **loại lợi thế ngữ cảnh của A**, kiểm tra bản đồ có **đủ khả năng truyền cho người mới để tái hiện hệ thống đang chạy** hay không; đồng thời thử nghiệm độ cô lập Public thực tế.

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
- **Mỗi round:** Knowledge package revision/hash, test request revision/hash do A xuất bản, reproducer/verifier agent IDs **mới**, chứng cứ kiểm soát ngữ cảnh/quyền, held-out suite độc lập, command/exit/trace và kết luận A dựa trên artifacts.
- Registry/manifest với stable ID, provenance, quan hệ `supersedes`, trạng thái hiện hành theo revision, kiểm tra integrity, báo cáo reconciliation và lịch sử sửa có thể hoàn tác.
- Source Dependency DAG manifest, Knowledge/Verification provenance edges và Runtime Interaction Graph riêng; reverse impact set với căn cứ include/exclude từng slice/test.
- `ownership_manifest`, `legacy_removal_manifest`, consumer migration plan, forbidden edges, negative test IDs và chứng cứ loại bỏ code/routes/permissions/config/sidecars.
- Kết quả cổng G0–G6: `PASS`, `FAIL`, `BLOCKED`, `NOT RUN` và giới hạn.
- Mọi divergence, nguyên nhân, sửa bản đồ/test, lần chạy lại và kết quả cuối.

Nếu cần test branch chi tiết, dùng [isolated-test-protocol.md](references/isolated-test-protocol.md). Nếu hồ sơ/index lộn xộn, dùng [knowledge-reconciliation-recovery.md](references/knowledge-reconciliation-recovery.md) **trước khi sử dụng tri thức hoặc nghiệm thu**. Sau mỗi lát cắt, cập nhật hồ sơ ngay để có thể tiếp tục ở phiên khác mà không suy đoán.

## Quy tắc không được vi phạm

- **Không viết Rust trước rồi tìm cách giải thích hành vi sau** khi G3 còn thất bại.
- **Không port mã legacy sai ownership hoặc tạo proxy/fallback giữ đường cũ** chỉ để parity với bản nguồn hay làm test cũ xanh.
- **Không biến nghĩa vụ tương thích ngược thành quyền sở hữu vĩnh viễn**; nếu chưa thể chuyển consumer, phải có kế hoạch tháo bỏ và để `BLOCKED` tại gate hoàn tất.
- **Không xóa tùy tiện contract `KEEP`, consumer hoặc persistent data**: phân loại và chuyển trách nhiệm/consumer trước, chứng minh cả behavior đúng lẫn đường cũ đã biến mất.
- **Không tái tạo bằng wrapper/copy-through**: việc test qua khi vẫn gọi Public gốc không chứng minh đã hiểu nó.
- **Không dùng agent phân tích để tự chứng minh biên bản, không tái sử dụng agent tái tạo sau khi sửa biên bản, không tái sử dụng verifier ở bất cứ đợt kiểm mới nào**; mỗi lần thử revision mới phải có fresh reproducer và fresh verifier thực sự.
- **Không chỉ yêu cầu 'đừng đọc source' bằng prompt**: nếu implementation gốc, held-out tests hoặc lịch sử của A vẫn truy cập được, phép thử độc lập phải `BLOCKED`.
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
