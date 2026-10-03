# Session / Sandbox Permission Model

## 1. Mục tiêu

Thiết kế tách rõ hai trách nhiệm vốn không nên nằm trong cùng một API:

1. **Chuẩn bị quyền** trên workspace.
2. **Chạy process** bằng đúng quyền mà Session đã yêu cầu.

`sandbox` chỉ cung cấp primitive cho hai việc này. `Session runtime` chịu trách
nhiệm compose nhiều workspace và nhiều Session, theo dõi readiness và publish
từng Session khi các quyền mà Session đó yêu cầu đã sẵn sàng.

Nguyên tắc chính:

~~~text
sandbox = registry một workspace + chạy một process
session runtime = multi-workspace + multi-session + readiness + mapping dependency
~~~

Không đưa batch, scheduler hay knowledge về Session xuống `sandbox`.

## 2. Boundary trách nhiệm

### Sandbox

`sandbox` chỉ biết các khái niệm của chính nó:

- filesystem path;
- `read_only` / `read_write`;
- network capability;
- registry mode;
- process request;
- native permission resource.

Public flow của sandbox:

~~~text
registry(path, access, mode)
  -> registry_result
  -> config.use(registry_result)
  -> process(process_request)
~~~

`sandbox` không biết:

- Session;
- session id;
- nhiều Session trong một batch;
- Session nào phụ thuộc workspace nào;
- workspace nào cần được ưu tiên;
- khi nào một Session được publish;
- policy retry/scheduling của Session runtime.

### Session runtime

`Session runtime` sở hữu composition:

- nhận nhiều Session;
- nhận nhiều workspace cần chuẩn bị quyền;
- gọi `sandbox::registry()` cho từng workspace;
- nhận kết quả hoàn thành độc lập của từng workspace;
- xác định Session nào yêu cầu đúng capability vừa hoàn thành;
- bind `registry_result` vào config của Session;
- publish Session ngay khi toàn bộ filesystem permission mà Session yêu cầu đã
  được bind.

## 3. Config model

Config cấp runtime chứa hai tập dữ liệu độc lập:

~~~cpp
struct SessionRuntimeConfig
{
    std::vector<SessionConfig> sessions;
    std::vector<WorkspaceConfig> workspaces;
};
~~~

`workspaces` mô tả **những quyền thực tế cần được chuẩn bị**:

~~~cpp
struct WorkspaceConfig
{
    std::filesystem::path path;
    sandbox::permission filesystem_access = sandbox::permission::read_only;
    sandbox::network_access network_access = sandbox::network_access::none;
    sandbox::registry_mode registry_mode = sandbox::registry_mode::reconcile;
};
~~~

`sessions` chứa config của từng Session.

## 4. SessionConfig giữ nguyên shape, đổi semantics

`SessionConfig` per-session không cần tạo một permission model thứ hai. Các field
cũ tiếp tục là source of truth:

~~~cpp
struct SessionConfig
{
    ...
    std::filesystem::path workspace_path;
    sandbox::config sandbox_config;
    sandbox::config runtime_config;
    ...
};
~~~

Semantics:

~~~text
workspace_path
  = workspace mà Session này muốn làm việc

sandbox_config
  = các capability workspace mà Session này yêu cầu được dùng

runtime_config
  = các capability runtime/artifact mà process của Session cần dùng
~~~

`sandbox_config` không còn mang nghĩa imperative kiểu:

~~~text
"hãy apply quyền này"
~~~

mà mang nghĩa declarative:

~~~text
"Session này cần chính xác các quyền này để chạy"
~~~

Không tạo thêm field như `requested_access` chỉ để lặp lại thông tin đã có trong
`sandbox_config`. Một source of truth tránh tình trạng hai biểu diễn quyền lệch
nhau.

## 5. Dependency không dựa vào index

Thứ tự của `sessions[]` và `workspaces[]` không tạo quan hệ permission.

Sai:

~~~text
workspaces[0] -> sessions[0]
workspaces[1] -> sessions[1]
~~~

`session_id` có thể tiếp tục dùng index để addressing trong runtime protocol,
nhưng index không mang semantics về quyền.

Dependency thực được xác định bằng capability mà Session yêu cầu:

~~~text
filesystem dependency = exact(path, access)
~~~

Ví dụ:

~~~text
Workspace registrations:
  A = D:/repoA + read_write
  B = D:/repoB + read_only

Sessions:
  S0 muốn D:/repoA + read_write
  S1 muốn D:/repoB + read_only
  S2 muốn D:/repoA + read_write
~~~

Quan hệ được suy ra từ dữ liệu:

~~~text
A -> S0, S2
B -> S1
~~~

Đổi thứ tự hai vector không được làm thay đổi quan hệ này.

## 6. Exact permission semantics

`read_write` và `read_only` là hai capability identity khác nhau.

Không áp dụng quan hệ suy diễn:

~~~text
read_write > read_only
~~~

Do đó:

~~~text
registration(repoA, read_write) != request(repoA, read_only)
registration(repoA, read_only)  != request(repoA, read_write)
~~~

Session chỉ được satisfy bởi registration có **đúng path và đúng access** mà nó
yêu cầu.

Sandbox hiện hỗ trợ đúng model này:

~~~cpp
bool config::requests(
    const std::filesystem::path& path,
    permission access) const;

Result<void> config::use(
    const registry_result& registration);

bool config::filesystem_bound() const noexcept;
~~~

`requests()` chỉ query declaration trong config. Nó không đọc ACL và không chạm
OS state.

`use()` chỉ bind resource khi `(path, access)` khớp chính xác. Nó không registry,
không reconcile và không tự sửa quyền.

`filesystem_bound()` cho caller biết toàn bộ filesystem request trong config đã
có native resource hay chưa.

## 7. Phase 1 - chuẩn bị quyền

Sau khi nhận `SessionRuntimeConfig`, runtime bắt đầu registry từng workspace:

~~~text
workspace A -> sandbox::registry(A)
workspace B -> sandbox::registry(B)
workspace C -> sandbox::registry(C)
~~~

Mỗi call sandbox cố tình xử lý đúng **một root**:

~~~cpp
sandbox::registry(
    {workspace.path, workspace.filesystem_access},
    workspace.registry_mode);
~~~

Kết quả của từng workspace độc lập:

~~~text
registry(A) -> result A
registry(B) -> result B
registry(C) -> result C
~~~

Session runtime có thể chọn chạy các registration tuần tự hoặc concurrent. Đây là
policy của Session runtime, không làm thay đổi API sandbox.

Không tồn tại yêu cầu phải có:

~~~text
sandbox::registry_all(...)
~~~

## 8. Khi một workspace hoàn thành

Giả sử runtime nhận:

~~~text
registry_result:
  path   = D:/repoA
  access = read_write
~~~

Runtime xét các Session chưa ready:

~~~text
session.sandbox_config.requests(repoA, read_write)?
~~~

Nếu `false`, result đó không satisfy dependency của Session.

Nếu `true`, runtime bind:

~~~cpp
session.sandbox_config.use(registration);
~~~

Sau đó kiểm tra:

~~~cpp
session.sandbox_config.filesystem_bound();
~~~

Nếu chưa bound hết, Session tiếp tục ở trạng thái registering.

Nếu đã bound hết, Session được publish:

~~~text
all requested filesystem permissions bound
  -> register_session(SessionConfig)
  -> session_ready
~~~

## 9. Session có nhiều filesystem dependency

Model không phụ thuộc giả định một Session chỉ có một path.

Ví dụ:

~~~text
S0 yêu cầu:
  repoA + read_write
  repoB + read_only
~~~

Flow:

~~~text
registry(repoA, RW) hoàn thành
  -> bind A
  -> filesystem_bound() == false
  -> S0 chưa ready

registry(repoB, RO) hoàn thành
  -> bind B
  -> filesystem_bound() == true
  -> publish S0
~~~

Readiness vì vậy là kết quả trực tiếp của các capability đã bind, không phải kết
quả của một index mapping hay một global barrier.

## 10. Network permission

Filesystem permission và network permission khác lifecycle.

Filesystem cần registry vì có host filesystem state phải chuẩn bị.

Network capability không cần filesystem traversal/ACL registration. Network vẫn
nằm trong `sandbox_config` của Session và được process consume theo policy sandbox.
`WorkspaceConfig::network_access` là policy mạng đã chuẩn bị cho workspace đó.

`internet_client` là một capability thật. Session yêu cầu nó chỉ được ready sau
khi một `WorkspaceConfig` cùng workspace hoàn thành pha chuẩn bị với:

~~~text
session.workspace_path == workspace.path
và
workspace.network_access == internet_client
~~~

`network = none` không yêu cầu capability mạng nào nên được xem là satisfied
ngay từ đầu.

Network không có `sandbox::registry_network()`. Registry mode vẫn chỉ áp dụng
cho filesystem. Session runtime giữ một readiness bit riêng cho network và kết
hợp nó với trạng thái filesystem:

~~~text
network_ready && sandbox_config.filesystem_bound()
  -> publish Session
~~~

Do đó readiness của filesystem không được biến thành một lý do để đưa network
registration giả vào cùng flow.

## 11. Phase 2 - chạy Session

Sau khi Session ready, permission bootstrap của Session đó kết thúc.

Tool flow tiếp tục dùng config đã được bind:

~~~text
Session
  -> ToolCallHandler
  -> sandbox::process_request
       config         = sandbox_config
       runtime_config = runtime_config
  -> sandbox::process()
~~~

`sandbox::process()` chỉ consume quyền.

Nó không:

- gọi `registry()`;
- refresh ACL;
- reconcile ACL;
- check trước xem ACL có tồn tại không;
- fallback sang cấp quyền;
- tự cứu caller khi caller bỏ qua Phase 1.

## 12. Nếu caller chạy process khi chưa registry

Đây không phải trường hợp để `sandbox::process()` tự sửa.

Trên Windows, process vẫn có thể được tạo với deterministic capability SID.
Nếu ACL cho capability đó chưa được đăng ký trên path, child truy cập path và OS
trả native `ACCESS_DENIED`.

Trên Linux, quyền không được bind vào Landlock resource tương ứng và access bị
native policy từ chối.

Semantics cố ý là:

~~~text
registry() = produce/prepare permission
process()  = consume requested permission
~~~

Process boundary không thực hiện hidden recovery.

## 13. Failure isolation

Registration failure thuộc workspace/capability đã thất bại.

Ví dụ:

~~~text
repoA + RW -> registry failure
repoB + RO -> success
~~~

Kết quả:

~~~text
Session cần repoA + RW -> không ready / registration failure
Session cần repoB + RO -> vẫn có thể ready và chạy
~~~

Không có lý do đóng toàn bộ batch chỉ vì một workspace độc lập thất bại.
Nếu workspace lỗi không có Session pending nào yêu cầu exact capability đó,
runtime phát `workspace_registration_failed` nonfatal với Error gốc.
Session có root yêu cầu chưa xuất hiện trong kết quả registration giữ pending
cho tới close/cancel; runtime không tự tạo lỗi registration bị thiếu.

Nếu nhiều Session cùng yêu cầu một capability:

~~~text
repoA + RW -> S0, S2, S5
~~~

một `registry_result` thành công có thể được bind/shared cho tất cả Session đó.
Native resource trong sandbox là opaque shared resource; Session không mutate nó.

## 14. End-to-end flow

~~~text
Caller / session-api plugin
          |
          v
SessionRuntimeConfig
{
  sessions[],
  workspaces[]
}
          |
          v
Session Runtime
          |
          +---------------- PHASE 1 ----------------+
          |                                         |
          | workspace -> sandbox::registry()        |
          |                 |                       |
          |                 v                       |
          |          registry_result                |
          |                 |                       |
          |                 v                       |
          | session.sandbox_config.requests(...)    |
          |                 |                       |
          |                 v                       |
          | session.sandbox_config.use(result)      |
          |                 |                       |
          |                 v                       |
          | filesystem_bound() && network_ready?     |
          |                 | yes                   |
          |                 v                       |
          |         register_session()              |
          |                 |                       |
          |                 v                       |
          |            session_ready                |
          |                                         |
          +-----------------------------------------+
                            |
                            v
                     PHASE 2 - RUN
                            |
                         Session
                            |
                         tool call
                            |
                            v
                    sandbox::process()
                            |
                     consume config
                            |
                       child process
~~~

## 15. Invariants

Thiết kế phải giữ các invariant sau:

1. `sandbox::registry()` xử lý một filesystem root mỗi call.
2. `sandbox::process()` không đăng ký hoặc sửa quyền.
3. `SessionConfig::sandbox_config` là declaration về quyền Session yêu cầu.
4. Dependency filesystem match theo exact `(path, access)`.
5. `read_write` không satisfy `read_only`, và ngược lại.
6. Permission mapping không phụ thuộc index của `sessions[]` hoặc `workspaces[]`.
7. `session_id` chỉ dùng để addressing/correlation, không dùng để suy ra quyền.
8. Session chỉ ready khi toàn bộ filesystem request đã bound và network request đã satisfied.
9. `internet_client` chỉ được satisfy bởi workspace tương ứng khai báo `internet_client`; `none` không cần capability.
10. Workspace registration failure chỉ ảnh hưởng các Session phụ thuộc filesystem hoặc network capability của workspace đó.
11. Batch/scheduling/readiness thuộc Session runtime, không thuộc sandbox.

## 16. Lý do không đưa batch vào sandbox

Thêm một API kiểu:

~~~text
sandbox::registry_batch(...)
sandbox::run_sessions(...)
~~~

sẽ buộc sandbox bắt đầu sở hữu policy không thuộc domain của nó: dependency giữa
workspace và Session, readiness, failure propagation, ordering và scheduling.

Giữ primitive nhỏ cho phép Session runtime tự compose:

~~~text
sequential registry
parallel registry
priority scheduling
bounded concurrency
retry policy
~~~

mà không thay đổi sandbox contract.

Đây là boundary chủ đích:

~~~text
Sandbox provides mechanism.
Session runtime provides composition and policy.
~~~

## 17. Phạm vi đồng bộ implementation

Khi hoàn thiện model này, các nơi cần đồng bộ là:

- `package/sessions`: runtime config, readiness và publish logic;
- `session_runtime`: IPC payload `{sessions, workspaces}` và session id routing;
- `plugins/session-api`: TypeScript type, validation và plugin schema;
- test Session runtime: exact permission matching, multi-session readiness,
  failure isolation và independence khỏi vector index;
- test sandbox: registry/process separation, exact binding và native denial khi
  process dùng permission chưa được đăng ký.

Sandbox core không cần một batch abstraction để hỗ trợ model này.
