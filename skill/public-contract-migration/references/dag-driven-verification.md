# DAG-driven verification — cấu trúc nguồn quyết định quy trình migration

Tài liệu đi kèm [SKILL.md](../SKILL.md). Trong Homegrowh Harness, tuân thủ `docs/ENGINEERING_RULES.md`. **Tất cả quyết định đọc, tạo biên bản, tái sử dụng chứng cứ, giao agent và kiểm chứng gia tăng đều phải xuất phát từ đồ thị có chứng cứ**, không chỉ từ danh sách file.

## 1. Định nghĩa và sự khác biệt quan trọng

### Đồ thị A: Source Dependency DAG

Một cạnh `A -> B` nghĩa là **A phụ thuộc B** (hướng từ consumer tới dependency). Duyệt từ Public theo hướng cạnh là phân tích **top-down**. Muốn tìm các Public bị ảnh hưởng khi B đổi, duyệt cạnh ngược (reverse reachability).

```text
Caller / Session
    ├── Public A ── Support A ── Leaf X ── Shared Leaf S
    │           └────────────── Leaf Y
    └── Public B ────────────── Leaf X
```

- Public không import/call Public khác **trong cùng lib có luật cô lập**; Support thuộc Public chỉ được owner gọi; Support không gọi Support; Leaf không gọi Leaf; Shared Leaf không phụ thuộc Public/Support/Leaf/Shared Leaf khác.
- **Không ép thành cây:** Leaf X có thể được cả Public A và B dùng; mỗi node vật lý/logical có stable ID và được tham chiếu lại, không nhân bản source hoặc proof.
- Public declarations, dynamic loads, OS/service boundaries và caller composition phải được ghi tường minh; **không suy từ naming conventions là đủ**. Khi luật repo bị vi phạm hoặc dynamic edges chưa rõ, ghi `UNKNOWN/BLOCKED` và điều tra, không tạo một DAG giả để tiếp tục.
- Source DAG có thể chứa **legacy edges sai trách nhiệm cần loại bỏ**; target DAG phải ghi `allowed_edges`, `forbidden_edges`, `removed_capabilities` theo [Ownership Cleanup & Negative Architecture Verification](ownership-cleanup-verification.md). **Không hợp thức hóa cạnh sai chỉ vì có trong source.**
- Tính DAG được kiểm tra bằng edge constraints, owner constraints và cycle detection. Nếu có cycle import/call trái luật, báo kiến trúc bất thường, không âm thầm refactor ngoài scope.

### Đồ thị B: Knowledge & Verification Provenance DAG

```text
SourceRevision/Contract ─→ Claim/Invariant ─→ KnowledgeRevision ─→ TestRequest
       │                       │                  │              │
       └─→ BaselineEvidence ───┘                  └─→ Reproducer ─→ VerifierRun ─→ GateDecision
```

Cạnh ở đây là *depends-on / derived-from*, không phải lời gọi runtime. Mỗi node có ID, hash/revision và đường tới artifact thực. Test PASS là **một sự kiện lịch sử**, chỉ có hiệu lực với phiên bản và điều kiện đã kiểm. Revision sửa sau FAIL tạo node mới với `supersedes`; không rewrite node cũ. Registry là index phái sinh, dựng lại được từ những node này.

### Đồ thị C: Runtime Interaction Graph (không mặc định là DAG)

State, DB, process, event bus, callback, locks, cursor, protocol và shared owner có thể nối Public A/B thành các vòng tương tác. Đồ thị này phục vụ **integration/concurrency/recovery tests**. Không được bỏ qua chỉ vì Source Dependency Graph phi chu trình.

## 2. Khóa manifest có chứng cứ trước khi xuất Knowledge Package

Với mỗi Public-slice, xây **dependency manifest** từ source revision hiện tại. Ví dụ dạng minh họa (không bắt buộc dùng YAML nếu repo có schema riêng):

```yaml
slice_id: P01-session-send
source_revision: <commit-or-provenance>
root_public_id: public.session-send
edges:
  - {from: public.session-send, to: support.session-send.validate, type: owner-support}
  - {from: support.session-send.validate, to: leaf.validation, type: calls}
  - {from: public.session-send, to: shared.error-shape, type: uses-primitive}
nodes:
  - {id: public.session-send, owner: session-send, source_ref: <path-function>, source_hash: <hash>}
  - {id: leaf.validation, owner: leaf, source_ref: <path-function>, source_hash: <hash>}
boundary_ids: [api.session.send, ipc.native.events]
shared_runtime_resources: [resource.session-state]
evidence_ids: [claim.T01, baseline.run01]
unknown_edges: []
# Target architecture còn phải khai báo allowed_edges/forbidden_edges
# và owner_manifest nếu source có legacy sai trách nhiệm.
```

**Dữ liệu mẫu không là thực tế của repository.** Nếu manifest không thể xác định một cạnh quan trọng, record đó chưa đủ để tuyên bố Public đã được khảo sát toàn bộ.

Kiểm tra bắt buộc:

1. Root Public là entrypoint thực mà caller dùng; mỗi node reachable có stable ID/source evidence, **edge direction và loại cạnh nhất quán**.
2. Bất biến architecture (owner Support, không Public→Public, leaf isolation, shared primitive independence) không bị vi phạm trong **target graph**. Ghi source violations/legacy edges vào removal manifest thay vì tái tạo chúng.
3. Shared dependency được tham chiếu bằng ID duy nhất, kiểm toán hash/provenance được ở nhiều Public.
4. Contract/event/resource boundaries nằm ngoài DAG được ghi riêng, không bỏ qua các đường runtime có thể vòng lặp.
5. Test matrix ánh xạ invariant/transition theo root Public tới evidence node; không coi coverage cạnh trong graph tương đương coverage hành vi.
6. Có thể tái dựng manifest từ source/evidence đã khóa và không lệ thuộc vào đường dẫn hoặc registry hiện hành.

## 3. Bắt buộc dùng đồ thị tại mỗi gate

| Gate | Điều được dẫn dắt bởi đồ thị | Điều không được làm |
| --- | --- | --- |
| **G0** | Phát hiện Public roots; khóa owner, KEEP/TRANSFER/REMOVE, forbidden edges, Source DAG/version | Phân slice theo file hoặc mặc định giữ chức năng legacy |
| **G1** | Duyệt top-down **reachable closure**; map `KEEP` lifecycle và separate legacy-removal ledger | Đọc cả repo hoặc đưa logic owner khác vào biên bản tái tạo |
| **G2** | Reuse chứng cứ primitive; khóa `KEEP` contract tests và legacy diagnostics/negative tests riêng | Xem baseline legacy của A là requirement parity |
| **G3** | Trích Knowledge Package `KEEP` từ subgraph; fresh reproducer và verifier kiểm parity + forbidden edges absent | Tái tạo legacy, tiết lộ source gốc/held-out hoặc giao toàn repo |
| **G4** | Thiết kế target theo `KEEP` invariant, giữ boundary hợp lệ và xóa forbidden edges | Port topology/source legacy 1:1 |
| **G5** | Reverse impact; `KEEP` differential và negative architecture checks trên B/C | Gọi việc xóa legacy là regression hoặc bỏ qua test `KEEP` |
| **G6** | Audit fingerprints, shared-runtime/caller interactions và legacy removal/consumer migration | COMPLETE khi còn owner cũ, route/permission/fallback legacy |

**Thứ tự đọc và chứng minh không mâu thuẫn:** *đọc* root Public trước, *chứng minh* các dependency primitive được dùng (nếu cần) trước khi đánh giá invariant được xây trên chúng, và *nghiệm thu* root Public bằng lifecycle/contract tests. Không buộc translate leaf trước Public.

## 4. Change impact và incremental re-verification

Với thay đổi `changed_nodes`:

1. Cố định `old_graph_revision`, `new_graph_revision`, xác minh thay đổi thực sự thuộc source/contract/fixture/evidence nào. Dùng **node/edge fingerprints**, không chỉ file timestamps.
2. Tính `affected_source_nodes = changed_nodes ∪ reverse_reachable(changed_nodes)` trên đồ thị **consumer → dependency**; lọc các Public roots trong tập ấy thành `affected_public_slices`. Cập nhật khi một cạnh được thêm/xóa, kể cả khi implementation node không đổi.
3. Mở rộng bởi các ràng buộc runtime khác: caller composition, shared DB/process/protocol, tests có fixture/boundary dùng chung. Đây là `affected_integration_tests`.
4. Từ provenance graph, truy ra các knowledge revisions/claims/gate decisions dựa vào node/edge đã đổi. Đánh `STALE` đúng phạm vi; giữ các kết quả PASS lịch sử. Nếu nguồn không đủ để xác định ảnh hưởng, **mở rộng phạm vi kiểm tra hoặc BLOCKED**, không đoán là không ảnh hưởng.
5. Những evidence cached có **source hash + contract + scope + fixture/test provenance** không đổi, còn hiệu lực và không phụ thuộc vào changed node vẫn có thể tham chiếu. Chúng **không** thay thế reproduction/substitution test bắt buộc của Public.
6. A xuất `impact_manifest`: changed node, reverse paths, affected Publics, runtime interaction edges, test cases included/excluded **cùng lý do**, trạng thái stale và yêu cầu fresh agent tương ứng.
7. Mỗi vòng yêu cầu test cần **fresh verifier**, mỗi revision biên bản sửa do chưa đạt cần **fresh reproducer**; graph chỉ giảm phạm vi/test trùng, **không miễn cổng độc lập**.

Ví dụ: Leaf X được Public A và Public B dùng, Public C không có cạnh tới X. Nếu X đổi, A và B cần impact review; C không cần bị invalidated **chỉ vì Source DAG**. Nhưng nếu runtime graph cho biết C tương tác với shared resource mà A/B dùng, cần kiểm tra lại các integration paths tương ứng.

## 5. Recovery từ đồ thị khi tài liệu lộn xộn

Nếu index sai/mất hoặc nhiều biên bản cùng nhận CURRENT:

1. Đọc manifests, source Git provenance, Knowledge Packages và test artifacts **thực**, không tin registry. Dựng lại source DAG, provenance graph và các runtime interaction refs.
2. Kiểm toán duplicate IDs, unknown/dangling edges, cycles, owner violations, hash mismatch, orphan runs, PASS gắn nhầm revision, mất Test Request hoặc agent identity.
3. Nếu hai biên bản mâu thuẫn, **không** chọn bản mới hơn theo timestamp. Giữ originals; ghi `CONFLICT/BLOCKED`, đối chiếu source và oracle.
4. Dựng index lại như một phép chiếu deterministic; lưu báo cáo diff/dry-run, changes và rollback. Semantic changes cần revision mới và fresh-agent verification theo skill.
5. Kiểm tra có thể đi từ **Public → dependency → claim → knowledge revision → Test Request → verifier run → gate**. Nếu thiếu cạnh bằng chứng critical, **không xuất PASS**.

**Tiêu chí thành công:** một agent hoàn toàn mới có thể xác định các Public-slices, phạm vi phụ thuộc và trạng thái tri thức còn hiệu lực từ artifacts mà không phải nghe lại mô tả từ tác giả cũ.

## 6. Artefacts tối thiểu

- `source-dag-manifest`: root, nodes, typed edges, hashes, unknown, boundaries.
- `ownership/legacy-removal-manifest`: KEEP/TRANSFER/REMOVE, target allowed/forbidden edges, consumer migration, negative tests và exit criteria.
- `runtime-interaction-manifest`: shared resources, caller composition, potential cycles, integration test IDs.
- `knowledge-provenance`: source/evidence/claim/knowledge revisions và `supersedes` edges.
- `impact-manifest`: changed nodes, reverse reachability, affected slices, reuse decisions, test scope.
- `graph-audit`: owner/cycle/reachability/integrity checks và findings.
- `verification-ledger`: round, fresh reproducer/verifier, request, result, artifacts.

Đây là **thông tin cần có**, không nhất thiết sáu file vật lý riêng. Tái dùng công cụ registry/format của dự án nếu đã đáp ứng tiêu chí; không refactor/move tài liệu cũ chỉ để đạt layout mẫu.
