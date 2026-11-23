# Knowledge Reconciliation & Recovery — kiểm toán và phục hồi tri thức Public

Tài liệu này là quy trình thao tác bổ trợ cho [SKILL.md](../SKILL.md). **Không giả định** biên bản, chỉ mục hay thư mục luôn được tổ chức nhất quán. Mục tiêu: sau bất kỳ lỗi đặt tên, cập nhật sai, thiếu liên kết hoặc mâu thuẫn trong tương lai, vẫn có thể **phát hiện → truy nguyên → sửa có thể hoàn tác → kiểm chứng lại**.

## 1. Nguồn sự thật và thứ tự tin cậy

- **Source/baseline oracle:** public contract, source revision gốc, các test/trace thực chạy trong phạm vi đã ghi.
- **Evidence gốc theo revision:** Knowledge Package, manifest đã khóa, Test Request, test suite/fixture hash, agent identity và isolation, trace/exit status, kết quả verifier độc lập. Mỗi tập evidence có đường dẫn/hash/version và provenance.
- **Registry/index:** chỉ là **phép chiếu tra cứu** từ những record trên, có thể xây lại; không là nguồn duy nhất của trạng thái PASS.
- **Tên file, vị trí, ngày sửa, lời tự báo cáo:** thông tin tìm kiếm phụ; **không dùng để xác nhận correctness**.

Nếu source Git hoặc test artifact từng được coi là chuẩn đã bị mất/sửa không có xác minh được, đánh dấu `MISSING-EVIDENCE/BLOCKED`. Không tái tạo bằng cách đoán nội dung, kết quả test hay hash.

## 2. Danh tính ổn định cho từng record

Mỗi Public-slice và mỗi evidence cần tham chiếu được các trường tối thiểu dưới đây (trong manifest, frontmatter, JSON hoặc một file ledger; **không bắt buộc phải đổi tên hàng loạt để phù hợp**):

| Trường | Ý nghĩa |
| --- | --- |
| `public_id`, `slice_id` | Danh tính logic bền vững độc lập với path |
| `source_revision`, `contract_revision` | Bản source/schema mà kết luận áp dụng |
| `knowledge_revision`, `knowledge_hash` | Phiên bản và SHA-256 bytes của Knowledge Package **thực sự giao** |
| `parent_revision`, `supersedes`, `change_reason` | Quan hệ lịch sử, vì sao thay |
| `round_id`, `test_request_hash` | Lần yêu cầu kiểm do A xuất, file test request đã khóa |
| `reproducer_agent_id`, `verifier_agent_id` | Agent mới của vòng tương ứng, quyền/ngữ cảnh đã xác minh |
| `test_suite_hash`, `fixture_hash`, `environment_id` | Kiểu thử, dữ liệu và môi trường hợp lệ |
| `run_id`, `evidence_refs`, `gate_decision` | Trace/output/exit code, verdict có nguồn, giới hạn |
| `record_status` | `CURRENT-VERIFIED / UNVERIFIED / STALE / SUPERSEDED / CONFLICT / MISSING-EVIDENCE` |

**Hai loại trạng thái khác nhau:** `gate_decision=PASS` mô tả một kết quả test lịch sử của đúng phiên; `record_status=CURRENT-VERIFIED` là kết luận hiện hành còn phù hợp với source/contract/scope/test. `STALE` không sửa lịch sử thành FAIL.

**Nguyên tắc fingerprint:** Hash raw bytes kiểm tra file đúng nội dung đã giao. Khi di chuyển file không làm thay bytes, hash không đổi; nếu reformat Markdown làm đổi bytes, phải lưu hash mới hoặc lưu bản artifact đã khóa để đối chiếu. Không tự tuyên bố hai bytes khác nhau “cùng nghĩa” rồi thừa kế PASS. Metadata/index update không làm thay biên bản đã khóa; nếu thay nội dung Knowledge Package, tạo revision mới.

## 3. Thời điểm bắt buộc audit

- Đầu mỗi Public-slice mới hoặc tiếp tục từ phiên khác.
- Ngay trước khi phát Knowledge Package/Test Request cho reproducer/verifier.
- Trước khi xét G0–G6, đặc biệt trước G3/G5/G6, và trước khi publish/cutover.
- Khi file bị đổi tên/move, registry thiếu record, nhiều bản cùng “current”, có diff bất thường hoặc test kết quả không phù hợp với claim.
- Khi source/contract/Shared Leaf hoặc fixture/test suite thay đổi có thể ảnh hưởng các slice đã nghiệm thu.
- Khi Source Dependency DAG đổi node/cạnh/owner hoặc Knowledge/Verification provenance graph mất/đứt liên kết; dùng [DAG-driven verification](dag-driven-verification.md) để tính reverse impact, không mặc định invalidate toàn bộ.
- Khi ownership decision đổi hoặc phát hiện legacy route/permission còn sống trong Public đã chuyển owner. Dùng [Ownership Cleanup & Negative Architecture Verification](ownership-cleanup-verification.md) để xác định KEEP/TRANSFER/REMOVE và invalidation đúng phạm vi; không hợp thức hóa legacy từ một PASS lịch sử.

Audit **mặc định rẻ và tự động trước**: liệt kê, so hash, check path/ref, trạng thái. Chỉ chạy lại expensive test/agent khi chứng cứ về **hành vi** đã thay đổi hoặc bị mất hiệu lực.

## 4. Thu thập và phát hiện sai lệch

1. **Chụp trạng thái trước sửa:** Git status, current branch/worktree, file listing, registry hiện có, revision/hash; giữ nguyên các file chưa commit và workspace khác. Lưu audit report vào nơi không ghi đè originals.
2. **Tập hợp bản ghi:** quét từ manifests, Knowledge Packages, test requests, runs/traces, Git lịch sử/commits liên quan và source/test có thể xác thực. Không dừng vì index thiếu, sai path, hoặc directory mới xuất hiện.
3. **Xây lại Source Dependency DAG, runtime interaction refs và đồ thị provenance** (theo [DAG-driven verification](dag-driven-verification.md)). Xác minh edge/owner/cycle và lấy reverse impact set khi nguồn đổi. **Đồ thị provenance**:
   `public_id/slice_id → source_revision → knowledge_revision/hash → round_id/test_request_hash → reproducer/verifier identities → suite/fixture → run evidence → gate decision`.
4. **Kiểm tra integrity:** thiếu file/ref, hash sai, artifact bị thay sau khi khóa, source đã đổi, registry trỏ sai, dangling link, orphan run, duplicate stable ID, nhiều current claim, thiếu verifier mới của round, không có exit code/trace, test suite bị thay hoặc không có bằng chứng isolation.
5. **Kiểm tra validity:** kết quả PASS có đúng knowledge hash **đã test**? đúng source/contract/scope? Hợp đồng chuyển đổi có đổi không? Shared primitive thay đổi có khiến slice phụ thuộc phải đánh giá lại? Dùng reverse reachability và runtime-interaction edges để xác định **đúng tập ảnh hưởng**; không tự đưa tất cả các Public vào STALE nếu không liên quan.
6. Ghi `audit_findings` theo loại `MISSING / DUPLICATE / ORPHAN / CONFLICT / HASH-MISMATCH / STALE / INVALID-GATE / BROKEN-LINK / UNKNOWN`, severity, đối tượng, bằng chứng và phạm vi ảnh hưởng. **Không tự giải quyết conflict bằng timestamp**.

## 5. Quy tắc hòa giải và sửa hai pha

### Pha 1 — Dry-run và phân loại

- **Pure metadata repair:** sửa đường dẫn, link, registry pointer, folder name khi nội dung artifact khóa vẫn xác thực được và quyền/truy cập không đổi. Chỉ yêu cầu integrity/reproducibility checks; **không cần chạy lại cùng-ngôn-ngữ test**.
- **Semantic change:** sửa input/output, invariant, transition, lifecycle, ownership, exception, expected behavior hoặc nội dung Knowledge Package dùng để triển khai. Tạo **knowledge revision mới**; bản cũ trở thành `SUPERSEDED` hoặc `STALE` theo phạm vi. Nếu là revision sửa vì FAIL/BLOCKED: **fresh reproducer + fresh verifier**. Đợt kiểm lại khác bất kỳ cần **fresh verifier**.
- **Source/test/fixture change:** đánh giá dependency impact; những record dùng source/fixture khác không tự kế thừa PASS. Bản ghi cũ giữ nguyên kết quả lịch sử; trạng thái current phải `STALE` cho đến khi chứng minh tương thích hoặc chạy gate cần thiết.
- **Conflict:** giữ các nguồn và ghi `CONFLICT`; mở source + test oracle để xác định. Không hợp nhất nội dung mâu thuẫn chỉ vì tên giống nhau.
- **Missing evidence:** nếu không thể truy về chính xác các artifact cần thiết, ghi `MISSING-EVIDENCE/BLOCKED`, yêu cầu verifier mới tái chạy các phép thử còn khả thi; không giả mạo history.
- **Duplicate chính xác:** hai bản có cùng nội dung, provenance và hash có thể chỉ định một path canonical và các alias/refs. Giữ bản gốc hoặc lưu artifact cũ an toàn; không xóa bừa.
- **Duplicate khác nội dung:** là hai revision/hypothesis, không được gom vô điều kiện.

Xuất **repair plan** gồm affected IDs, old→new references, hash trước/sau, quyết định mỗi finding, diff đề xuất, tác động tới gate và cách rollback. Không đụng source ứng dụng, baseline oracle, private tests hoặc dữ liệu của người khác chỉ để dọn tài liệu.

### Pha 2 — Sửa tối thiểu và xác minh

1. Giữ bản sao đã khóa/commit hoặc một snapshot có hash của các metadata sẽ sửa. Không rewrite record đã có kết quả test; **thêm** record correction/supersedes khi phải đổi semantic.
2. Sửa registry và references theo repair plan. Chỉ move/rename khi có thể chứng minh không làm mất liên kết; không xóa evidence thất bại để “làm sạch”.
3. **Tái dựng registry deterministically** từ records/evidence đã xác thực; nếu nhiều candidate current hợp lệ nhưng không thể chọn, hiển thị `CONFLICT` và không công bố một current duy nhất.
4. Chạy integrity checks, kiểm tra hash, liên kết, vòng dependency, provenance và phép tái lập kết quả từ run artifacts; so trước/sau. Đảm bảo khả năng rollback.
5. Nếu một sửa chữa chạm semantic/current proof, A phát Knowledge Package/Test Request mới và tuân thủ gate G2–G6 liên quan với **agent mới đúng quy tắc**; không tự đặt `PASS` sau khi chỉ sửa tài liệu.
6. Lưu `repair_id`, ai/phiên thực hiện, old/new hash, diff, lệnh/checks đã chạy, findings còn lại, `BLOCKED` và mapping gate ảnh hưởng.

## 6. Thiết kế index khuyến nghị

Không ép các dự án phải dùng một file JSON riêng nếu đã có hệ thống registry tương đương. Nếu chưa có, tạo chỉ mục nhỏ **có thể sinh lại từ evidence** — chẳng hạn:

```text
knowledge/
  registry.json                 # index phái sinh; KHÔNG phải oracle
  slices/<slice_id>/
    manifests/                  # stable IDs, source refs, revision/hash
    records/                    # immutable knowledge artifacts per revision
    test-requests/              # immutable requests per round
    runs/                       # execution artifacts, verifier/agent identity
    repairs/                    # audit findings, diffs, rollback
```

**Không dùng folder layout này để ép di chuyển dữ liệu cũ.** Đầu tiên xác nhận nơi lưu hiện có và cách hệ thống thực sự đọc/ghi.

## 7. Kiểm tra khả năng phục hồi

Giả lập **mất registry nhưng giữ records/source/Git/test artifacts** trong một workspace thử nghiệm cô lập (không xóa index thật). Một agent mới không có lịch sử phải:

1. Tìm lại các Public-slices và gói tri thức theo stable IDs/provenance.
2. Tái lập quan hệ knowledge revision → test request → reproducer → verifier → run evidence.
3. Xác định record nào đủ chứng cứ hiện hành; record nào `STALE`, `CONFLICT`, `MISSING-EVIDENCE`.
4. Phát hiện và báo cáo các kết quả PASS không hợp lệ cho revision hiện tại.
5. Xây lại index mà **không cần đoán**, không làm mất record thất bại và không đụng data thật.

Nếu không thể thực hiện, ghi vấn đề như **thiếu khả năng phục hồi**, sửa cách lưu provenance hoặc giữ lại evidence cần thiết; không công bố hệ thống có thể phục hồi chỉ vì cấu trúc folder trông gọn.

## 8. Kết quả bàn giao

- `audit-report`: danh sách findings, provenance và mức độ chắc chắn.
- `repair-plan`: dry-run diff, old/new refs/hash, impact, rollback.
- `repair-log`: thay đổi thực hiện, checks, nguồn chứng cứ, vấn đề còn lại.
- `rebuilt-registry` nếu cần, có thể tái tạo từ cùng tập records.
- `gate-impact`: PASS nào vẫn hợp lệ, PASS nào trở thành STALE, cần fresh agent/test ở đâu.
- `graph-impact`: Source DAG + provenance graph đã tái dựng, reverse-reachable Public-slices, runtime interactions, ownership/forbidden-edge changes và căn cứ include/exclude test.

**Tiêu chí đóng công việc:** registry có thể truy vết đến evidence, không còn mâu thuẫn critical chưa xử lý, sửa chữa có rollback, không mất lịch sử, và gate/coverage được đánh giá lại trung thực. Mọi điều chưa thể chứng minh phải được ghi `BLOCKED` hoặc `UNKNOWN`.
