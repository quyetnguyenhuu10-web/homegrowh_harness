# Isolated Test Branch Protocol — Public replacement

Tài liệu này đi kèm [SKILL.md](../SKILL.md). Mục đích: dùng test branch/worktree **thực sự** để kiểm tra agent tái tạo được Public từ **biên bản + những điểm đọc source/repository mà tài liệu dẫn tới**; sau đó verifier độc lập đối chiếu cùng-ngôn-ngữ và ngôn-ngữ-đích. **Không yêu cầu cấm đọc implementation gốc.**

## 0. Tách trách nhiệm viết/kiểm, điểm đọc repo và quyền sửa trước khi chạy

| Vai trò | Không gian truy cập | Chứng cứ phải lưu |
| --- | --- | --- |
| **A — Knowledge Author/Gatekeeper/Test Requester** | Source/contract gốc, baseline và biên bản | Source revision, knowledge package revision/hash, **test request revision/hash theo từng đợt**, checklist coverage/unknown và tiêu chí nghiệm thu đã công bố |
| **B — Reproducer** | Biên bản khóa + **source_read_map** dẫn tới implementation gốc, caller/contract/Leaf trong repo ở revision xác định; test công khai | Agent ID, danh sách điểm source đã tham khảo, source/knowledge hash, branch và diff replacement |
| **C — Independent Verifier** | Oracle gốc, test runner đầy đủ, held-out tests riêng, output của B để kiểm thử | Verifier ID, test suite revision/hash, lệnh chạy, fixture, exit status, traces và first divergence |

**Không tự đổi vai:** A không vừa viết B vừa xác nhận; B không tự làm verifier cuối của chính B. Reproducer được tham khảo source/knowledge/history của repo, nhưng không được tiếp cận hidden held-out chưa công bố trước thời điểm khóa; **C độc lập với người viết B** và không tự chỉnh expected để cứu bản triển khai. Dùng **reproducer mới nếu tri thức phải sửa sau FAIL**, và verifier agent mới mỗi đợt đánh giá chính thức; có thể tái chạy harness đã khóa. Khi sửa knowledge, phát hành revision/hash mới và cập nhật source_read_map trước lần triển khai kế tiếp; không phải tạo môi trường cấm đọc source.

**Quyền đọc so với quyền sửa:** B **được đọc source Public gốc**, documentation và dependency/caller cần thiết ở revision khóa. A phải ghi những chỗ cần đọc và boundary dừng; B chỉ **sửa** implementation trong worktree riêng. Giữ kín held-out/fixture/expected của C và cách ly DB/port/process mutable của các run. Thiếu ACL chặn đọc source gốc **không phải** G3 blocker. Không đánh đồng việc xem source với đường runtime proxy/delegate về bản gốc: đường runtime đó vẫn bị cấm.

**Khóa trước khi phát lệnh:** A cố định biên bản + file manifest + **source_read_map** + hash source và **viết Test Request có round ID** (Public-slice, baseline, test cần chạy, fixture/test hash, tiêu chí PASS/FAIL/BLOCKED, exit code/trace/first divergence yêu cầu). Verifier mới xác minh held-out fixtures + hash trước khi xem implementation B. B không thấy hidden held-out fixtures khi viết code. Mọi chỉ dẫn có tính chất contract phát sinh phải được ghi vào tài liệu/version mới, không chỉ truyền bằng lời.

**Preflight bắt buộc:** trước khi cấp Knowledge Package cho B, A phải audit `public_id/slice_id`, knowledge hash và record status theo [Knowledge Reconciliation & Recovery](knowledge-reconciliation-recovery.md). **Không** chọn bản mới nhất theo thời gian hoặc dựa vào registry chưa được đối chiếu. Nếu có `CONFLICT/STALE/MISSING-EVIDENCE` liên quan đến hợp đồng critical, dừng `BLOCKED` và phục hồi trước. Không dùng test branch để xóa hoặc “làm sạch” history gốc.

**DAG preflight:** dùng [DAG-driven verification](dag-driven-verification.md) để xác định Source Dependency **reachable closure** của Public cần tái tạo. Từ đó lập `source_read_map` gồm **path + symbol/line range + hash/revision + owner + lý do + điểm dừng**, **cho phép đọc cả implementation Public gốc**. Việc đọc thêm source khi phát hiện dependency chưa được map phải được ghi bổ sung và phân loại owner; không mặc định port cả repo. Verifier dùng manifest để kiểm boundary/shared-runtime tests; source đổi thì xuất reverse impact set thay vì chuyển PASS mù quáng.

**Ownership cleanup preflight:** dùng [Ownership Cleanup & Negative Architecture Verification](ownership-cleanup-verification.md) để khóa `KEEP/TRANSFER/REMOVE/TRANSITION/UNKNOWN`, contract/consumer/owner chính thức và `forbidden_edges`. B **chỉ tái tạo `KEEP`**, không được nhận legacy orchestration, exports hay tests `TRANSFER/REMOVE` như mục tiêu parity. Verifier mới nhận hai suite riêng: **positive differential tests cho KEEP** và **negative architecture tests cho forbidden behavior**; consumer migration tests được chạy với owner mới, không giữ route/RPC legacy trong B để làm suite cũ xanh.

**Chu kỳ bắt buộc:**

```text
A xuất biên bản v1/hash1 → B1 mới tái tạo → A yêu cầu test R1 → C1 mới kiểm → FAIL
A sửa biên bản v2/hash2 → B2 mới tái tạo → A yêu cầu test R2 → C2 mới kiểm → ...
Nếu chỉ cần kiểm lại code/môi trường cùng v2: A yêu cầu test R3 → C3 mới kiểm
```

Mỗi đợt lưu đầy đủ mapping `round_id → knowledge_hash → test_request_hash → reproducer_id → verifier_id → artifacts → gate_decision`. A giữ vai trò người xuất biên bản/đề nghị kiểm thử và người kiểm tra bằng chứng; **không tự implementation hoặc tự đóng vai verifier**.

## 1. Topology khuyến nghị

```text
                 Test fixtures / contract runner (Verifier C giữ độc lập)
                                     |
              +----------------------+----------------------+
              |                      |                      |
        Source branch/worktree  Same-language branch   Target branch/worktree
           Public A gốc          Public B tự viết         Public C Rust
           caller giữ nguyên    caller giữ nguyên       caller giữ nguyên
              |                      |                      |
           state-A                state-B                state-C
         trace-A/db-A           trace-B/db-B           trace-C/db-C
```

Tạo các nhánh nếu cần, ví dụ `test/<slug>-baseline`, `test/<slug>-same-language`, `feat/<slug>-rust`. **Branch không phải bằng chứng, và branch không đủ để cách ly quyền của agent**; kết quả chạy, trace, quyền thực tế và điều kiện test mới là bằng chứng. Có thể dùng worktree detached cho oracle khi đã cố định revision; nhưng phải bảo đảm hai đường triển khai không tác động lẫn nhau.

## 2. An toàn trước khi tạo test branch

**Owner của các thao tác dưới đây là A/Gatekeeper (agent điều phối), không phải B/C.** A phải **tự chạy** các bước kiểm tra Git → tạo branch → checkout worktree → xác minh → bàn giao; không spawn agent mới với yêu cầu “tạo branch rồi tự checkout”. Chỉ khi workspace đã chuẩn bị/kiểm tra xong, A mới giao Public reproduction cho B hoặc test cho C.

1. Chạy `git status --short --branch`, `git rev-parse HEAD`, `git worktree list` trên repo gốc. Xác nhận baseline thực (commit + trường hợp có nguồn chưa commit). **Không tự stash/commit/reset hay xóa file** của người khác.
2. Chọn thư mục worktree riêng, **không** nằm trong thư mục build/output của app đang chạy, đặt tên khác nhau cho baseline/B/C.
3. Thí dụ **chỉ khi refs/đường dẫn chưa tồn tại và đã kiểm tra an toàn**:

   ```powershell
   git worktree add -b test/session-send-baseline D:\worktrees\send-baseline <baseline-commit>
   git worktree add -b test/session-send-same-language D:\worktrees\send-ts <baseline-commit>
   git worktree add -b feat/session-send-rust D:\worktrees\send-rust <baseline-commit>
   ```

   Đây là mẫu minh họa; **không chạy nguyên lệnh** nếu có refs/path trùng, quyền truy cập chưa có, hoặc baseline tồn tại trong uncommitted changes chưa được đưa sang test bằng phương án được phép.
4. Nếu nguồn chưa commit quan trọng, ghi lại provenance và chuyển bản sao vào test workspace theo cách không ghi đè nguồn; không lén chốt revision không chứa những thay đổi đang chạy.
5. **Xác minh checkout trước khi giao:** `git -C <worktree> branch --show-current`, `git -C <worktree> rev-parse HEAD`, `git -C <worktree> status --short --branch` và `git worktree list`; ghi lại path tuyệt đối, branch, commit, snapshot/knowledge hash, file allowlist và các thay đổi sẵn có. Không nhầm **tạo nhánh** với **checkout thực sự** vào thư mục mà agent sẽ làm việc.
6. **Bàn giao bằng địa chỉ cụ thể:** A gửi cho B/C path worktree, branch, commit base, **file/symbol/line-range của source được phép và khuyến nghị đọc**, phạm vi file được sửa, phép thử cần chạy, phần không được port và người giữ oracle. **B không sửa Git topology; C không sửa implementation.** Nếu thiếu branch/path/checkout hoặc gặp xung đột, A xử lý trước khi giao.
7. **Dùng chung Git history của source được phép:** worktree trên repository nguồn là hợp lệ khi mục tiêu là tái tạo từ tài liệu + repo. Git commit gốc và source gốc **không cần loại khỏi object database**. Chỉ tách write worktree, test fixtures và test runner độc lập; kiểm tra replacement không proxy/delegate sang file gốc lúc chạy. Một branch sạch không chứng minh parity nhưng **thiếu deny-read ACL không làm fail G3**.

## 3. Điều kiện chạy A/B/C phải so sánh được

- Cùng **test code `KEEP` đã khóa**, fixture/schema/input và pre-state cho positive parity. Chạy riêng negative architecture suite trên B/C; A còn legacy là historical diagnostic, **không** phải baseline expectation của B/C. Bảo vệ held-out tests không bị “học thuộc” trong quá trình viết B.
- Ghi knowledge hash, agent ID/session, workspace access manifest, test suite hash và chứng cứ về isolation cho mỗi lần thử; so hash thực tế B nhận với bản A khóa.
- Cùng OS/platform và dependency versions khi contract có phụ thuộc; những khác biệt bắt buộc phải có lý do trong hồ sơ.
- **Không dùng chung tài nguyên mutable:** SQLite WAL, runtime settings, journal, logs, image store, sockets/port, Named Pipe, temp directory, locks, process IDs. Tạo snapshot sạch riêng cho mỗi run; không copy DB đang mở theo cách phá consistency.
- Stub/mock external dependency phải giống nhau giữa A/B/C; chạy thêm test caller thật với external systems thật hoặc sandbox có kiểm soát khi khả thi. Không dùng mocks che mất lifecycle/IPC đang chứng minh.
- Khi có sự kiện bất đồng bộ, thu **event trace có correlation identity** và causal ordering; không tự sửa timestamp/IDs hoặc bỏ events để “ổn định”. Chỉ normalize phần không được contract quy định, và chứng minh normalization không xóa sai lệch.
- Dữ liệu nhạy cảm: dùng fixture giả/làm sạch, không ghi token trong log, không xóa môi trường thật khi cleanup.

## 4. Thử thay Public cùng ngôn ngữ — gate không được lách

- Công việc triển khai do agent B thực hiện dựa trên **Knowledge Package + source_read_map + repo gốc**; A là người nghiên cứu, viết biên bản và gatekeeper, **không** tự thực hiện B rồi lấy làm chứng minh biên bản của mình.
- Chỉ thay **Public `KEEP` mục tiêu** và Support thuộc nó nếu cần chứng minh; giữ caller, other Public, wire contracts và external service **còn hợp lệ** nguyên dạng. Consumer migration từ legacy phải được khai báo/kiểm riêng, không sửa ngầm để giả vờ substitution.
- **Được đọc và tham khảo toàn bộ source trong scope đã chỉ** để giữ đúng behavior; **không** gọi lại bản Public gốc ở runtime, không bọc proxy/forward, không mang theo nguyên khối legacy sai ownership để làm “bản tái tạo”. Có thể gọi các Leaf nguyên trạng từ bản đồ nhưng phải kê khai: kết quả chỉ chứng minh orchestration của Public, **không** tự chứng minh implementation Leaf.
- Ghi lại diff trước/sau substitution. Nếu phải sửa caller hoặc public contract `KEEP` để chạy, đánh dấu `FAIL/BLOCKED` cho phép thử thay thế; **consumer migration `TRANSFER` chỉ hợp lệ khi là bước riêng có owner + test/trace**, không lén coi đó là parity.
- So baseline trace `KEEP` vs same-language trace `KEEP`, kể cả trước/sau error paths, released resources, sự kiện cuối. Chạy negative tests xác nhận legacy exports/routes/RPC/grants/fallback/sidecars không còn trong B và consumer đã chuyển. Phát hiện divergence đầu tiên, phân loại *model thiếu* / *test thiếu* / *code B lỗi*; sửa bản đồ, test, B và chạy lại **toàn bộ test hợp lệ**.
- Phải có run ít nhất một lần trên **held-out/negative/fault** scenario, không chỉ happy path đã dùng để triển khai.
- **A phát hành Test Request trước mỗi lần kiểm; C của đợt đó phải là verifier mới** chạy và xuất artifacts. A kiểm tra command, exit code, revision, fixture, trace, coverage và nguyên nhân first divergence, không nhận PASS từ thông báo của verifier/reproducer.
- Nếu test fail, phân biệt: *tài liệu/điểm đọc thiếu/sai*, *B diễn giải source chưa đúng*, *implementation B lỗi*, *oracle/test/môi trường lỗi*. Nếu cập nhật biên bản, tạo hash/revision mới, sửa điểm đọc nếu cần và yêu cầu verifier mới cho đợt nghiệm thu mới. Không sửa baseline expectations hoặc tiết lộ private held-outs để đạt PASS.

## 5. Thử thay target và tích hợp

- Chỉ sau G3, port B/spec sang Rust hoặc ngôn ngữ đích. Chạy **cùng** suite; không cho Rust có lối đi tắt khiến mọi test không kiểm thử Rust thực sự.
- Không port `TRANSFER/REMOVE` hoặc adapter quá hạn sang Rust; kiểm export/build graph, services/routes/permissions và startup/recovery paths để **chứng minh absence**. Hành vi source legacy không là oracle parity.
- Thử thay target Public ở boundary cùng version, giữ real caller không đổi; kiểm thử mọi shared resource với Public khác khi tích hợp.
- Nếu A≠B, **không vội sửa Rust**: kiểm tra bản đồ/same-language reproduction. Nếu A=B mà C khác, điều tra Rust runtime, encoding, ownership và boundary. Nếu riêng integration fail, điều tra composition/shared resources.
- Chỉ cleanup test process/data/worktree **thuộc test** sau khi artifact đã được giữ; không tự phá dữ liệu hoặc branch của người khác.

## 6. Định dạng kết quả lưu trữ tối thiểu

```text
<slice-id>/
  baseline-revision.txt
  knowledge-manifest.md       # version/hash, contract refs, nguồn, quyền, exclusions
  dependency-manifest.md      # Source DAG nodes/edges/owner/source-hash
  ownership-manifest.md       # KEEP/TRANSFER/REMOVE/TRANSITION/UNKNOWN và owner/caller
  legacy-removal-manifest.md  # forbidden edges, consumer migration, absence tests
  runtime-interaction.md      # shared state, caller composition, integration tests
  impact-manifest.md          # changed edges/nodes, reverse impact, scope tests
  registry-reference.md       # stable Public ID, trạng thái từ provenance, không phải oracle
  test-requests/              # round ID, yêu cầu test do A xuất, hash và tiêu chí
  agent-isolation.md          # agent/session IDs, quyền sửa và tách held-out; không cần deny-read source
  source-read-map.md          # điểm đọc file/symbol/line-range, revision/hash, owner, lý do, điểm dừng
  topology.md
  fixtures/                   # chỉ test data, không secret
  test-matrix.md
  negative-tests.md           # forbidden exports/routes/grants/sidecars; B/C absence
  lifecycle-map.md
  runs/
    baseline/<run-id>/        # command, exit code, trace, artifacts
    same-language/<run-id>/
    target/<run-id>/
    substitution/<run-id>/
    transfer-validation/<run-id>/  # A package hash, B/D identity, C/E verifier mới, request & evidence
  divergences.md             # first differing observation, source proof, fix, rerun
  repairs/                   # audit findings, metadata/semantic diff, rollback, checks
  final-gates.md             # G0–G6 & limitations
```

**Không cần nhất thiết tạo đủ file nếu dự án lưu các thông tin này ở nơi khác**, nhưng hồ sơ phải truy vết được knowledge package/hash, **source_read_map và source revision/hash**, **Test Request từng đợt do A xuất**, danh tính **reproducer mới sau revision sửa fail** và **verifier độc lập mới mỗi đợt kiểm**, quyền sửa/worktree, fixture, kết quả và lý do PASS/FAIL/BLOCKED. Khi registry mất/hỏng, phải tái dựng từ manifests/Git/test artifacts; bằng chứng mất thì `BLOCKED`, không tự suy diễn. Tất cả phép so sánh phải tái chạy được. Tự test trên B **không** thay thế kiểm chứng độc lập của C; việc B đã đọc source gốc không làm mất giá trị của C.
