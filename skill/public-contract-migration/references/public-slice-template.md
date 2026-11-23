# Mẫu hồ sơ chứng minh vòng đời, tái tạo và migration của một Public

> Tạo **một bản sao** cho từng Public-slice. Dùng file này làm sổ chứng cứ sống; không tự đánh dấu hoàn thành nếu chưa chạy test. **Người viết biên bản không được tự implementation bản thay thế để tự xác nhận biên bản.** Trong mọi bảng, `UNKNOWN/BLOCKED/NOT RUN` là trạng thái hợp lệ, không phải `PASS`.

## 0. Nhận diện, ranh giới, source chuẩn

| Trường | Giá trị |
| --- | --- |
| Public-slice ID / capability | |
| Source revision (commit + dirty snapshot nếu có) | |
| Public declaration + implementation entry | |
| **Source read map** (đường dẫn, symbol/line-range, revision/hash, mục đích và nơi dừng) | |
| Caller thực sự dùng API này (bằng chứng call site) | |
| Operations trong scope | |
| Ngoài scope / Public khác không đọc xuyên | |
| Owner state, resource, process, event | |
| Ngôn ngữ/runtime nguồn → đích | |
| Public wire/ABI/schema/storage/OS phải giữ | |
| Ràng buộc riêng đã được user chốt | |

## 0A. Ownership và Legacy Removal Manifest

> Bắt buộc theo [Ownership Cleanup & Negative Architecture Verification](ownership-cleanup-verification.md): **không mặc định tái tạo mọi code/endpoint của nguồn**. Phân biệt `KEEP` (hợp đồng hợp lệ), `TRANSFER` (đúng owner khác), `REMOVE` (thừa/sai trách nhiệm), `TRANSITION` (adapter tạm có exit criteria), `UNKNOWN/BLOCKED` (chưa rõ). Code còn tồn tại không chứng minh contract còn hợp lệ.

| Capability/operation/route ID | Owner chính thức và owner cũ | Caller/consumer evidence | Classify | KEEP contract test hoặc negative test | Consumer migration / exit criteria | Trạng thái |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |

- Owner decision và hợp đồng nguồn đã chốt (không đoán từ source có sẵn):
- `allowed_edges`, `forbidden_edges`, `removed_capabilities` trong **target DAG**:
- Các legacy exports/routes/handlers/config/grants/sidecars/fallback phải loại bỏ:
- Các consumer phải chuyển sang owner mới; API mới; migration về persisted data:
- Mọi `TRANSITION` còn tồn tại: owner, deadline/exit condition, removal test; blocker nếu chưa tháo:
- Nơi lưu legacy diagnostic (lịch sử, **không phải oracle parity**) và Keep-only baseline:

**Negative Architecture Verification checklist (cần chứng cứ chạy thực):**

- [ ] Không còn legacy source/import/export/handler/registration/sidecar sai ownership trong replacement/target.
- [ ] Không còn RPC/HTTP/IPC route, fallback hoặc config/grant/permission kích hoạt legacy.
- [ ] Runtime negative tests xác nhận đường bị cấm không thể gọi được, kể cả startup/restart/error recovery.
- [ ] Các caller/consumer đã chuyển tới owner thật và vẫn hoàn thành workflow.
- [ ] Các test chỉ bảo vệ legacy đã được phân loại; test hợp đồng `KEEP` vẫn nguyên giá trị.
- [ ] Legacy data đã được bảo toàn hoặc chuyển đúng contract; audit evidence của bản gốc không bị xóa.
- [ ] Không còn `TRANSITION` vượt điều kiện kết thúc trước khi ghi `COMPLETE`.

## 0B. Registry, provenance và phục hồi biên bản

> Dùng [Knowledge Reconciliation & Recovery](knowledge-reconciliation-recovery.md) mỗi khi tái sử dụng hồ sơ, trước các gate và khi index/biên bản thiếu, trùng, sai liên kết hoặc mâu thuẫn. **Registry chỉ là chỉ mục có thể dựng lại**, không phải căn cứ độc lập để kết luận PASS.

| Field | Giá trị hoặc chứng cứ |
| --- | --- |
| Stable `public_id`, `slice_id` (không gắn với path) | |
| Record ID, knowledge revision/hash (nội dung thực đã khóa) | |
| Source/contract revision mà evidence áp dụng | |
| Parent revision / supersedes / change reason | |
| Registry pointer, đường artifact gốc và Git provenance | |
| Record status: CURRENT-VERIFIED / UNVERIFIED / STALE / SUPERSEDED / CONFLICT / MISSING-EVIDENCE | |
| Kết quả audit gần nhất (thời điểm, checks, findings) | |
| Có thể khôi phục từ records/artifacts nếu mất registry không? | |
| PASS history gắn source/test/agent/knowledge hash nào? | |
| Gate bị ảnh hưởng khi knowledge/source/test thay đổi | |

**Sổ sửa chữa (không sửa đè chứng cứ cũ):**

| Repair ID | Finding + affected record | Old → new reference/hash | Metadata hay semantic? | Dry-run diff / rollback | Integrity checks + trạng thái gate |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

**Kiểm toán trước khi tiếp tục hoặc nghiệm thu:**

- [ ] Đã đối chiếu registry ↔ manifests ↔ Git/source ↔ test requests/runs; không chỉ đọc file “mới nhất”.
- [ ] Đã tái dựng/kiểm toán được Source DAG, knowledge provenance và những runtime interaction refs, kể cả khi mất index.
- [ ] Không có `PASS` gắn sai knowledge hash, source revision, test fixture/suite hoặc thiếu agent độc lập.
- [ ] Record mâu thuẫn/thiếu evidence đánh `CONFLICT/BLOCKED`; không chọn theo timestamp.
- [ ] Các bản FAIL, bản cũ và trace vẫn truy vết được; thay đổi có diff và rollback.
- [ ] Thay đổi thuần đường dẫn đã chạy integrity check; thay đổi semantic đã đánh stale/superseded và yêu cầu kiểm thử mới đúng gate.

## 0C. Knowledge + Repository Read Map và cổng độc lập

| Thành phần | Giá trị/bằng chứng |
| --- | --- |
| Knowledge Author / Gatekeeper / Test Requester A (ID, nhiệm vụ, quyền) | |
| Biên bản tri thức version + SHA-256/commit được khóa trước giao việc | |
| **Điểm đọc source trong repo**: Public implementation gốc, caller, contract, Leaf/Shared Leaf; path + symbol/line range + revision/hash + owner + điểm dừng | |
| File B được **đọc** so với file B được **sửa**; không mặc định cấm đọc source gốc | |
| Reproducer B (agent ID, phiên, nhánh và các điểm source thực tế đã tham khảo) | |
| Verifier C của **đợt kiểm hiện tại** (ID mới, quyền oracle và giữ held-out) | |
| Test Request do A phát hành (round ID, revision/hash, phạm vi, tiêu chí PASS/FAIL/BLOCKED) | |
| Held-out suite version/hash, nơi lưu kín, người sở hữu | |
| Tiêu chí nghiệm thu đã công bố trước khi B triển khai | |
| Cách chạy lại; logs, commands, revisions, fixture và trace artifacts | |
| Nếu fail: biên bản revision mới, **agent D mới + verifier E mới**, quyền truy cập và round ID mới | |

**Phân biệt điều cần chứng minh:** A kiểm chứng *đúng với nguồn* và viết **biên bản + điểm đọc repo + Test Request**; B/D dùng **tài liệu + repo có chỉ dẫn** để tái tạo, không phải code từ số 0; C/E độc lập kiểm chứng *kết quả thay thế thực thi* bằng held-out/contract đã khóa. A chỉ cấp gate từ artifacts của verifier; **B được đọc source cũ, không phải là lỗi phân quyền**. Trong lượt kiểm chính thức dùng verifier mới không tham gia code B; ghi nguồn/phiên đã tham khảo, không kết luận thiếu độc lập chỉ từ việc cùng đọc một repo.

**Kiểm tra rẻ trước khi khởi tạo fresh agent (chỉ đánh PASS khi đã kiểm tra):**

- [ ] Từng invariant/claim gắn source reference hoặc baseline test và revision.
- [ ] Các state, transition critical, error, cancel, cleanup, concurrency và recovery được test hoặc có blocker.
- [ ] Biên bản đọc độc lập không cần lời giải thích ngoài văn bản/ngữ cảnh A.
- [ ] Biên bản chỉ rõ **file/symbol/line-range** cần đọc trong repo, revision/hash, vì sao đọc và dừng tại boundary nào; ghi bổ sung nếu phát hiện dependency còn thiếu.
- [ ] Test criteria được khóa trước và không phụ thuộc bản B; held-out fixture chưa bị lộ.
- [ ] A đã phát hành Test Request theo round với pass/fail criteria, fixture/test hash và artifacts bắt buộc trước khi verifier bắt đầu.
- [ ] Có agent triển khai trong worktree riêng; verifier của **mỗi đợt đánh giá chính thức** độc lập với implementer và giữ hidden held-out chưa lộ.
- [ ] Quyền đọc source gốc là hợp lệ; **quyền sửa chỉ nằm trong worktree B**, hidden held-outs/fixtures của verifier không được dùng để viết code.
- [ ] Có đường chạy oracle/caller thật, fixture riêng và artifacts tái lập.

## 1. Đồ thị phụ thuộc riêng Public-slice

> **Bắt buộc:** xem [DAG-driven verification](dag-driven-verification.md). Manifest bên dưới không chỉ mô tả source: nó là **đầu vào xác định phạm vi đọc, Knowledge Package, chứng cứ được phép tái sử dụng, test scope và impact/recovery**. Đọc từ Public xuống; kiểm tra role/owner/cycle và tách các runtime interactions không nhất thiết phi chu trình.

| Dependency manifest field | Giá trị / đường artifact / source evidence |
| --- | --- |
| `root_public_id`, `source_dag_revision/hash` | |
| `reachable_node_ids` và source refs/hashes | |
| `typed_edges` (caller→dependency), owner/role từng cạnh | |
| `shared_dependency_ids` và evidence fingerprints đã tái sử dụng | |
| `external_boundary_ids` và `unknown_edges` | |
| Kiểm tra DAG/owner/layer/cycle/reachability | |
| Runtime interaction manifest (shared resources, caller composition, test IDs) | |
| Knowledge/Verification provenance graph refs (revision, claim, round, gate) | |
| `ownership_manifest`: allowed/forbidden edges và removed capabilities | |

| Cạnh | Owner | Vai trò đối với Public | Source evidence | Kiểm chứng |
| --- | --- | --- | --- | --- |
| Public → Support thuộc chính nó | | | | |
| Public/Support → Leaf | | | | |
| Leaf → Shared Leaf (nếu có) | | | | |
| Public → external protocol/OS/DB | | | | |
| Shared state/resource với Public khác | | | | |

- Cạnh nghi vấn vi phạm isolation (Public→Public, support→support, leaf→leaf):
- Shared Leaf đã kiểm chứng (reference evidence/test, không cần đọc Public khác):
- Các owner khác phải tham gia integration test nhưng không nằm trong slice:

**Change impact — bắt buộc ghi khi source, dependency, evidence hoặc contract thay đổi:**

| Changed node/edge/hash | Reverse-reachable Public slices | Runtime interactions ảnh hưởng | Evidence/Gates trở thành STALE | Test include/exclude và lý do | Đã được verifier mới kiểm? |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

**Không** tuyên bố PASS chỉ vì Dependency DAG đã đủ cạnh; contract/lifecycle/differential/integration phải được chứng minh độc lập. Không tự invalidation tất cả Public nếu ảnh hưởng đã xác định được, nhưng không bỏ qua shared-state/caller interactions.

## 2. Public contract quan sát được — chỉ `KEEP`

| Dimension | Cam kết cần giữ | Source proof (path:function/line/test) | Baseline test ID |
| --- | --- | --- | --- |
| Input, validation, precondition | | | |
| Output, return/error code, shape | | | |
| Error cause, mapping, fail-fast | | | |
| Auth/permission/security | | | |
| Events, order, delivery, EOF | | | |
| State, idempotency, concurrency | | | |
| Side effects, persistence/receipts | | | |
| Resource/process ownership | | | |
| Cancel, timeout, cleanup | | | |
| Restart/recovery/legacy data | | | |

## 3. Bản đồ **toàn bộ vòng đời thuộc owner hợp lệ (`KEEP`)**

**State diagram hoặc đường dẫn tới diagram:**

```text
[Initial] -> [Initialized] -> [Ready] -> [Active] -> [Terminal]
                         \-> [Failure] -> [Cleanup]
  Thay thế bằng state machine có chứng cứ của Public đang xét.
```

**Transition ledger** — một hàng cho mỗi chuyển trạng thái/nhánh, gồm cả lỗi/race:

| ID | From → To | Trigger & precondition | Actor/owner | Observable output/event/effect | Failure/abort/cleanup | Invariant + source proof | Test IDs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T01 | | | | | | | |
| T02 | | | | | | | |

**Checklist vòng đời (đánh `N/A` với lý do nếu không áp dụng):**

- [ ] Init/configuration/admission và invalid input.
- [ ] Ready/registration/handshake/identity.
- [ ] Mọi operation, nhánh success và failure.
- [ ] Đồng thời, thứ tự nhân quả, reentrancy, duplicate/retry/idempotency.
- [ ] Cancellation, pause/resume, timeout, slow consumer/backpressure nếu liên quan.
- [ ] Process/resource ownership, release, cleanup khi thành công/lỗi/crash.
- [ ] Durable commit, partial-write, crash boundary, restart/recovery nếu liên quan.
- [ ] Kết thúc/terminal, tái sử dụng sau kết thúc, delete/shutdown nếu liên quan.
- [ ] Tất cả **đường critical** có source evidence, baseline tests hoặc blocker rõ ràng.

**Khoảng trống và giả thuyết chưa chứng minh:**

| Unknown/assumption | Tác động | Cách bác bỏ/kiểm chứng | Trạng thái |
| --- | --- | --- | --- |
| | | | |

## 4. Branch/worktree cách ly và bộ test chung

| Môi trường | Branch/worktree + revision | Runtime/dependencies | Dữ liệu test riêng | Trạng thái |
| --- | --- | --- | --- | --- |
| A — Public nguồn nguyên bản | | | | |
| B — Public tự tái tạo **cùng ngôn ngữ** | | | | |
| C — Public ngôn ngữ đích | | | | |

- A/B/C/D agent IDs, thời điểm tạo mới, chính sách isolation và quyền hiệu lực:
- Biên bản revision/hash **B thực sự nhận** và đối chiếu hash:
- Test Request round ID/hash do A phát hành và verifier mới thực sự nhận:
- Test runner, test commit/hash và cách chạy lại:
- Fixture ID/hash, schema, baseline state:
- Các side-effect sinks riêng: SQLite, logs, files, ports, named pipes, process:
- Held-out tests được khóa trước khi viết Public B:
- Rule so sánh nondeterminism (chỉ các field *không* thuộc contract):
- Test trace/artifact paths, redaction bí mật:

## 5. Evidence matrix: ba implementation, một contract `KEEP`

| Test ID/transition | Kịch bản | Expected/observable oracle | A: baseline | B: same-language | C: target | A↔B / A↔C | B substitution | C substitution |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | Happy path & state | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Invalid input/error/auth | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Ordering/stream/receipts | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Concurrent/duplicate/race | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Cancel/timeout/cleanup | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Crash/restart/recovery | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Held-out/fault injection | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |
| | Cross-Public/shared-resource integration | | NOT RUN | NOT RUN | NOT RUN | UNKNOWN | NOT RUN | NOT RUN |

**Không được** biến token/ID/event order thành “khác biệt vô hại” khi đó là một phần contract `KEEP`. **Không** đưa output của legacy `TRANSFER/REMOVE` từ A vào oracle parity; chúng cần negative checks riêng ở B/C.

| Negative test ID | Forbidden capability/edge/route/permission | A: legacy diagnostic | B: absent? | C: absent? | Consumer migrated? | Evidence/exit status |
| --- | --- | --- | --- | --- | --- | --- |
| | | HISTORICAL | NOT RUN | NOT RUN | NOT RUN | |

## 6. Chứng minh **tái tạo cùng ngôn ngữ**

- Xác minh **B là agent mới, không có prior history/memory/summaries** liên quan:
- Cơ chế cưỡng chế không thể đọc implementation Public gốc/held-out tests (không chỉ nhắc bằng prompt):
- Knowledge Package version/hash B nhận, public interface/dependency được cấp:
- C độc lập, oracle/held-out tests và đường lưu artifacts:
- Test request do A phát hành trước khi verifier chạy (round ID, suite, exit/trace yêu cầu, điều kiện PASS/FAIL):
- Bản đồ/contract revision dùng để viết B:
- Xác nhận biên bản và gói của B chỉ chứa contract `KEEP`, không yêu cầu tái tạo `TRANSFER/REMOVE`:
- Forbidden edges/negative tests B phải vượt qua, không dùng proxy/fallback legacy:
- Công việc thực sự được viết lại ở Public (và Support thuộc Public khi cần):
- Leaf/primitive nguồn được giữ lại và giới hạn chứng cứ tương ứng:
- Kiểm tra **B không copy/delegate/wrap/fallback sang implementation Public A**:
- Test harness giữ nguyên caller, các Public khác và contract `KEEP`; nếu cần chuyển consumer cũ phải ghi migration step riêng:
- `KEEP` baseline differential tests + held-out tests, cùng negative architecture tests:
- Substitution test với caller thật:
- First divergence (nếu có), source evidence, lỗi trong mô hình hay code B:
- Phân loại fail: biên bản thiếu/sai; B hiểu sai; B code lỗi; test/oracle/môi trường sai:
- Nếu sửa tri thức: **revision/hash mới → agent D mới → verifier E mới**, không tái sử dụng B/C; kết quả lần thử mới:
- Nếu chỉ kiểm lại cùng biên bản do lỗi code/môi trường: verifier agent **mới** cho đợt kiểm, không gọi lại C:
- Bản đồ/test đã cập nhật và full rerun (không biến expected baseline thành kết quả mong muốn):
- Kiểm toán artifacts bởi A: command, exit code, fixture hash, revision, trace, coverage:
- **Cổng G3:** PASS / FAIL / BLOCKED / NOT RUN; lý do:

## 7. Chuyển ngôn ngữ và kiểm chứng hệ thống

- Thiết kế đích dựa trên invariant (khác implementation gốc ở đâu, vì sao hợp lệ):
- Các boundary byte/canonical hoặc lifecycle bắt buộc:
- Unit/property tests và target differential tests:
- Target substitution vào caller không đổi:
- Full integration, concurrent load, fault injection, startup/shutdown, DB legacy:
- Các diff còn tồn tại, mức độ, nguyên nhân, đường xử lý:
- Chạy lại regression slices liên quan khi shared primitive/boundary thay đổi:
- Ownership Cleanup Gate: consumer moved, forbidden routes/permissions/legacy code absent, transition retired, data safe:

## 8. Cổng nghiệm thu và lịch sử kiểm chứng

| Cổng | Điều kiện | Kết quả (PASS/FAIL/BLOCKED/NOT RUN) | Evidence artifact / command |
| --- | --- | --- | --- |
| G0 — Scope và baseline | Biết API/boundary và nguồn chạy chuẩn; khóa owner + KEEP/TRANSFER/REMOVE/TRANSITION | | |
| G1 — Lifecycle map | Có transition ledger của KEEP, source proof, legacy removal ledger, unknown rõ | | |
| G2 — Baseline tests | KEEP baseline critical; legacy diagnostic tách khỏi parity | | |
| G3 — Knowledge transfer + same-language replacement | Biên bản khóa version, agent sạch, KEEP differential/held-out/integration và B negative checks đạt | | |
| G4 — Target implementation | C build/chạy KEEP thật, loại legacy sai owner khỏi target | | |
| G5 — Target differential/substitution | A/B/C đối chiếu KEEP; B/C negative checks và consumer migration đạt | | |
| G6 — Full integration + Ownership Cleanup | Full workflow, dữ liệu, lifecycle, cutover; forbidden edges absent, transitions đã tháo | | |

**Lịch sử thay đổi/chạy test:** ngày, commit SHA, lệnh chạy, kết quả, trace, divergence, bản đồ sửa, rerun.

**Sổ từng đợt kiểm chứng — bắt buộc ghi một hàng cho mỗi lần yêu cầu test, không gộp các verifier khác đợt:**

| Round ID | Knowledge revision/hash | A Test Request revision/hash | Fresh reproducer ID (nếu cần) | Fresh verifier ID | Fixture/test hash | PASS/FAIL/BLOCKED | Artifacts và first divergence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R01 | | | | | | NOT RUN | |
| R02 | | | | | | NOT RUN | |

**Tuyên bố nghiệm thu:** Nếu chưa có verifier độc lập, hidden tests nguyên vẹn hoặc artifacts có thể tái chạy, G3 là `BLOCKED`; **không yêu cầu chứng minh ACL từ chối quyền đọc source gốc**. Public này chỉ được ghi `VERIFIED-REPLACEABLE` khi G0–G5 theo scope PASS **cả positive KEEP parity, build/typecheck và negative architecture checks**; toàn migration chỉ được ghi `COMPLETE` khi G6 và Ownership Cleanup PASS. **Legacy sai ownership còn sống không được nhận COMPLETE.** Nêu rõ giới hạn của test: không tuyên bố chứng minh tuyệt đối mọi lịch chạy.

**Chỉ cấp nghiệm thu hiện hành** khi status record là `CURRENT-VERIFIED` cho đúng knowledge/source/test scope, integrity audit không còn finding critical và lịch sử các gate vẫn có evidence. Nếu status `STALE/CONFLICT/MISSING-EVIDENCE`, không kế thừa PASS cũ để thay thế việc kiểm chứng.
