# Electron Desktop

Desktop mở renderer do Chat Backend phục vụ. Mọi thao tác của Desktop dùng
địa chỉ Chat cục bộ đã cấu hình. Chat gọi trực tiếp Root API khi cần tạo hội
thoại, đọc dữ liệu hoặc chạy Session. Root và Chat có vòng đời độc lập.

### Build

- `npm --prefix backend run build` tạo Root API artifact.
- `node plugins/chat-workspace/scripts/build-backend.mjs` tạo Chat Backend.
- `npm --prefix host/desktop run build:js` tạo Desktop và renderer. Dùng
  `npm --prefix host/desktop run build` khi cần biên dịch Native executable.

## Cấu hình và chạy

**Khởi động cả Root → Chat → Desktop bằng một lệnh PowerShell** từ thư mục gốc:

    npm run start:all

Script `scripts/start-all.mjs` tự chờ Root sẵn sàng, đọc URL
`chat_control_ready` và truyền đúng cổng động của Chat cho Desktop.
Không cần gõ URL hay token. Đóng Desktop hoặc nhấn `Ctrl+C` trong terminal
chạy script để dừng cả ba tiến trình do script khởi tạo. Nếu cổng Root `8080`
đang được sử dụng, script báo lỗi và **không** kill hoặc dùng lại một Root
ngoài quyền sở hữu; hãy đóng phiên cũ trước khi chạy lại.

**Chạy thủ công (khi muốn quản lý ba vòng đời độc lập):**

Chạy lần lượt trong các terminal riêng tại root của repository:

    npm --prefix backend start
    node plugins/chat-workspace/scripts/start-backend.mjs --root-url "http://127.0.0.1:8080"

Root mặc định chạy tại `127.0.0.1:8080`; các cấu hình Native/SQLite
được mô tả trong [hướng dẫn Root](../../backend/README.md). Chat tự chọn
cổng cục bộ và xuất một dòng JSON `chat_control_ready`, ví dụ:

    {"type":"chat_control_ready","url":"http://127.0.0.1:51423/v1/models"}

Dùng đúng `url` thực tế trong dòng đó để mở Desktop:

    npm --prefix host/desktop start -- --chat-model-url "http://127.0.0.1:51423/v1/models"

Cổng `51423` chỉ là ví dụ; mỗi lần chạy có thể khác nhau. Cả ba tiến trình
không yêu cầu token cấu hình thủ công hoặc biến môi trường bật dịch vụ.
Chat và Desktop chỉ dùng loopback với kiểm tra nguồn request; Desktop
tiếp tục kiểm tra IPC sender, và renderer được phục vụ tại `/chat/`.
Loopback không phải cơ chế định danh tiến trình: ứng dụng không tin cậy
trên cùng máy vẫn có thể truy cập cổng Chat/Root. Hãy giới hạn chế độ này
cho máy cá nhân tin cậy; kết nối Root trực tiếp từ xa vẫn cần xác thực HTTPS.

Các endpoint model, quyền, repository, MCP, font và Undo thuộc Chat.
SQLite và Native Session thuộc Root. Đóng Desktop giải phóng cửa sổ và các
extension của Desktop. Chat và Root được dừng riêng theo vòng đời dịch vụ.

## Production extension layout

The production Host uses **one renderer** for Chat Workspace and installed
extension views. `src/desktop_preload.public.ts` allocates the generic workspace outlet,
right panel, extension rail and splitter. `src/view_contributions.owner.ts`
validates extension identities and mounts their declared scripts and styles,
with lifecycle cleanup. `src/extension_workspace.owner.ts` owns the extension
catalog, installation controls, selection and panel visibility.
`src/host_panel_layout.owner.ts` owns the outer panel splitter. Git contributes its
independently bundled view from `plugins/github/src/panel/embedded.ts`, owns
its toolbar, tree, diff and inner splitter, and runs its data backend under
the Host-managed extension process. Chat Workspace never imports Git; Host
never parses Git data.

Host validates the plugin panel entry URL, then loads its CSS and script into
the existing Chat renderer. The Chat page CSP permits localhost plugin
assets; Git's server limits cross-origin API access to the exact Chat origin
provided by Host. The panel can be hidden and reopened without unmounting
Git or changing the Tree/Diff DOM identity. Switching repository releases
the old Git instance and mounts the new one. No `WebContentsView`, panel
bounds IPC or separate panel preload is involved.

## Source responsibilities and naming

`src/desktop_host.public.ts` and `src/desktop_preload.public.ts` are the
**direct Electron bundle entrypoints**, emitted as `dist/main.cjs` and
`dist/preload.cjs`. The Host Public owner starts exactly once when its bundle
executes, composes independently owned operations, and implements startup,
shutdown and authorized request policy. The Preload Public owner keeps
`contextBridge` authority and composes renderer-side view and buffer owners.
The old `main.ts` and `preload.ts` forwarding entries were retired. The
independent Chat Workspace startup fixture now bundles the same authoritative
Public preload source as production, exercising its actual contextBridge API.
`src/desktop_protocol.public.ts` is the Host's thin re-export of the
canonical `package/desktop_protocol` contract.

The scoped Host support modules are named
`desktop_host.<responsibility>.support_public.ts`: `workspace_runtime`
owns only Desktop's connection to the external Root/Chat HTTP boundaries, `panel_lifecycle` alone
owns active/retained panels, revisions, teardown and repository handoffs,
`extension_package` validates and builds extension packages, `models`
registers provider models through the Host, `extension_setup` owns
configuration IPC, `extension_commands` handles renderer extension
requests, `agent_deploy` handles agent deployment/open operations with
its serialized mutation queue, `agent_renderer` owns correlated renderer
ACKs, and `system_ipc` exposes narrow OS clipboard/repository operations.
Each support group receives explicit inputs from the Public composition
boundary, rather than reading another support group's private state.

Separate long-lived capability owners use `*.owner.ts` and a name that
identifies **what** they own: the extension catalog, execution runtime, agent
control listener, extension workspace, contributed views, navigation history,
active-repository buffer, and Host panel layout. The pure reuse predicate is
`extension_panel_reuse.ts` (not an owner). Stylesheets are named for their
visual domain: `desktop_shell.css`, `extension_panel.css`,
`extension_workspace.css` and `navigation_history.css`. CSS module typing
is declared once in `css_modules.d.ts`.

This arrangement follows `docs/ENGINEERING_RULES.md`: responsibility is in
the filename, orchestration remains at Public/Support level, and there is no
anonymous lifecycle owner. Do not merge these modules back into the entrypoints.

Verify using:

`bun test plugins/github/tests/embedded_layout.test.ts` (production shell,
Git-owned frame and splitter contracts),

`bun test host/desktop/test/extension-catalog.test.ts host/desktop/test/extension-runtime.test.ts`
(production extension registration and process ownership),

`node host/desktop/test/chat-workspace.e2e.mjs` (non-repository), and
`node host/desktop/test/chat-workspace.e2e.mjs --git` (real Git diff and
stable DOM through both Git splitters).

The older process/streaming notes below document earlier Desktop iterations
and are retained for historical context.

`build` first rebuilds the native `homegrowth_harness_cli` target in the existing
Release CMake tree, then builds the Host and independent UI. The native executable
must match the Session/Terminal source: an older executable can return command IDs
without supporting the Desktop delta route. Close Desktop before rebuilding and
reopen it afterwards so resident processes load the new executable.

The Root and Chat backends own their respective storage. Desktop's
`--profile` selects its UI/profile directory; `--runtime-config` selects
the Host extension runtime configuration only. `job_owner_host.exe`
contains Host-owned extension descendants, not either backend service.

## Ownership and delivery

Electron installs its narrow Host IPC handlers, then connects to the already
running Root/Chat HTTP services before loading the workspace page. Closing
Desktop only releases Host-owned panels, extension processes and client state;
it never requests Root/Chat shutdown. UI independently reveals navigation,
ChatContainer, history and restored composer selections as each is ready.

The earlier Session/Message Hub notes below describe legacy transport paths,
not Desktop process ownership in the current split architecture.

- UI owns ChatContainer, tool renderers, navigation, render buffer diff, scroll,
  optimistic user rows, and presentation activity state. Its composer generates
  a UUID `input.id`. The user row is appended synchronously using that ID before
  IPC. Host echo and persisted `input_id` use the same identity.
- Host uses `manager_conversation`, `conversation_list`, `@hh/parse-token` (`lib/parse-token`), the
  existing Session API and tool-event dispatcher. It does not run tools or
  reconstruct the Session model/tool loop.
- Send is routed with conversation and Send IDs. Host acknowledges promptly,
  saves the explicitly selected access under the native `repo.json` lock, then
  Session acquires the native lease and retains it through model/tool execution
  and Session cleanup. A provisional `access=pending` rolls back on normal close.
- Parsed text fragments are published immediately, independently of SQLite
  writes. A text row uses conversation + Send/run + native stream + channel;
  snapshots reconstruct exactly that ID. Host sends data; only UI compares it.
  Equal rows retain their object and DOM identity. Changed text patches that
  same keyed row. Ending token animation never changes the React key.
- `running/completed/failed` Send events travel through Message Hub, always with
  conversation + Send IDs. UI maintains sidebar spinners independently of which
  conversation is selected. Late starts cannot resurrect a completed Send.
- UI renders 120-row pages and at most 240 rows, preserving DOM anchors in both
  directions. Streaming follows the bottom only while pinned. Scrolling up
  suspends following; returning to the bottom resumes it. History projection
  currently scans stored events to correlate tools before slicing a render
  window; the scan itself is not bounded to 240 database events.
  An older-page read that trims nothing keeps accepting live rows arriving
  during that read; a pending row is not mistaken for unloaded newer history.
- DB and PTY receipt/ACK processing keep their existing independent ownership.
  Unopened/trimmed rows do not block persistence. View IDs reject stale page
  responses after a conversation switch. Terminal bubbles are read-only; native
  terminal ownership stays with the conversation through separate Sends.
- The native Terminal forwards deltas directly to the shared Desktop Hub inbox.
  Its worker pool remains alive after Send; output and the matching command finish
  reach the dispatcher even when the model has finished. Shutdown uses the same
  conversation and delta route, and only targets resources from this Host's Sends.
- Image tool results preserve their existing data URLs for live rendering and
  DB restore. Screenshot metadata alone is not used as a browser image source.
- Error banners copy their complete original error through the isolated
  Electron clipboard operation and expose selectable details. Structured Host
  errors are available in the profile's `errors.jsonl` for diagnosis.

Closing the shell waits for an active Send to release its lease before closing
resident runtimes. This version does not introduce a new cancellation protocol,
implicit reconnection, or crash recovery for uncommitted RAM events.

## Verification

```powershell
npm --prefix host/desktop run typecheck
npm --prefix host/desktop test
npm --prefix plugins/ui test
npm --prefix host/desktop run verify:events
npm --prefix host/desktop run smoke
npm --prefix host/desktop run test:clipboard
npm --prefix host/desktop run test:e2e
npm --prefix host/desktop run test:terminal
```

Smoke launches a hidden real Electron window, native Hub and Plugin Service with
test storage inside `.verify-audit`. The E2E fixture uses a loopback SSE model and
a unique synthetic credential, erased in `finally`; no paid model is called.
It checks the actual composer, optimistic user DOM, native Session request,
streaming/snapshot identity, spinner and scroll behavior. Native GUI/credential
tests need the ordinary desktop account's access, outside a restricted sandbox.

`test:terminal` runs a real native PTY through the shared Hub, worker inbox,
dispatcher, SQLite and Electron tool renderer. It requires output while the Send
is active and after it finishes, unchanged row/DOM identity, final completion,
and both output stages in the owning conversation's database.

After updating the manifest or renderer, close and reopen Desktop so the resident
Plugin Service and page load the new contract. Session API 4.0.1 fixes the stale
API 22 static runtime schema; it does not invent registry/permission fields.

MCP dùng panel UI hiện có và native service `mcp_client_runtime` qua Message Hub.
Chat Workspace sở hữu MCP qua public facade `lib/mcp-workspace`, lưu `configs/mcp.toml`
và đóng kết nối khi workspace runtime kết thúc. Host chỉ khởi chạy workspace, không quản lý MCP.
Thêm mới luôn `connected=false`. Model dùng `ListMcp({})`
để xem MCP đã kết nối và `LoadMcp({servers:[id,...]})` để chọn chính xác một/nhiều MCP.
Tool definitions được Session công bố từ Request kế tiếp; không có load-all.
Xem [MCP contract](../../docs/MCP_RUNTIME.md). Chạy `npm run test:mcp` sau build
để kiểm tra UI/Hub/banner bằng profile, DB và cấu hình thử riêng.
