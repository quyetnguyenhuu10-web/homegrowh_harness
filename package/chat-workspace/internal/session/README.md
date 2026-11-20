# @hh/desktop-session

API Session dành cho Desktop; có **một** public entrypoint:
`createSessionApi(options).send(payload, eventBuffer)`.
Đây không phải Plugin Loader hay trình render UI.

## Một địa chỉ PTY delta chung cho mọi conversation

Desktop khởi tạo **một lần** inbox và đăng ký địa chỉ Message Hub trước khi
gửi bất kỳ `TerminalRun` nào. `hub` là một kết nối Message Hub dành riêng cho
inbox, do caller cung cấp (không phải import ngược từ Session sang Hub/UI/DB):

```ts
import { createSessionApi, createTerminalDeltaInbox } from "@hh/desktop-session"

const inbox = createTerminalDeltaInbox(hub, { workerCount: 4 })
await inbox.start()
// Truyền cùng địa chỉ này cho MỌI createSessionApi / conversation:
const terminal_delta = { endpoint: inbox.endpoint, address: inbox.address }
const api = createSessionApi({ ...sessionOptions, terminal_delta })

// Chỉ có RAM: mỗi conversation được gán một worker cố định; worker đó có
// nhiều buffer riêng, giữ thứ tự {conversationId,terminalId,commandId,kind,bytesBase64}.
const batch = await inbox.readBatch("conversation-123")
await dispatchFrames(batch.frames) // caller persists/processes these successfully
await inbox.ack("conversation-123", batch.through)
// Khi Desktop thoát: await inbox.close() (đóng kết nối hub được cung cấp).
```

Session Runtime chuyển tiếp `conversation_id`, `terminal_delta_endpoint`,
`terminal_delta_address` vào Terminal tool. Terminal Runtime gửi delta qua
địa chỉ chung bằng **Message Hub**, không qua Session event buffer.
Trong package 0.2, `peek()` và `drain()` không xóa dữ liệu. Consumer cũ phải
chuyển sang `readBatch()` + `ack()`. ACK không được vượt cursor đã đọc hay
tác động conversation khác. `subscribe` chỉ báo availability, không ACK.
`reconnect(newHub)` explicit thay transport cùng endpoint và giữ nguyên
worker, stream ID, buffer/cursor; không retry/reconnect ngầm.

Request retry là chính sách **riêng** của Session composition, không phải
transport reconnect hay provider SDK tự chạy lại. Khi `max_request_retries`
được cấu hình (0–5), mỗi Request thất bại trước khi có phản hồi/tool được
native Session xác nhận có thể được thử lại tối đa số lần đã chọn. Nếu tiếp
tục lỗi, thời gian chờ sau **từng lần lỗi** là 5, 10, 15, 20, 25 giây; khi
thành công dừng ngay. Native Session tự cấp turn ID mới, bảo toàn đầu vào,
phát event retry đồng bộ trước khi Request tiếp theo bắt đầu. Nếu vẫn lỗi
sau lần cuối, giữ nguyên lỗi gốc và bổ sung thông báo hết lượt retry.

Worker được cân bằng theo **số conversation** khi gán lần đầu, không chia
round-robin từng delta (sẽ phá thứ tự). Inbox chỉ giữ RAM; caller nối
`host/desktop/package/event_dispatcher` để ghi DB và cập nhật UI độc lập;
inbox chưa được tự động tạo bởi package Session khi caller không truyền Hub.

## Input: hợp đồng UI và conversation owner

Đã đối chiếu trực tiếp với
`plugins/ui/src/chat_container/composer.public.tsx` và TUI.
UI phát `ChatInput`: `{ type:"send", id, text, items }`, trong đó
`items.model_id`, `items.access`, `items.reasoning_effort?` là giá trị
menu được chọn. Desktop thêm **`conversation_id`** của chính ChatContainer
vào envelope trước khi gọi API; UI chưa phát trường này bên trong `items`.
Không suy ra conversation từ biến `current` hoặc thay đổi selection toàn cục.

Ví dụ tích hợp từ Host đã sở hữu Plugin Service registry:

```ts
import { createSessionApi } from "@hh/desktop-session"

const session = createSessionApi({
  registry, // Existing Plugin Service client: resolve(capability) -> handle.invoke(name, input)
  workspace_path: "D:/homegrowh_harness",
  runtime_config_path: "D:/homegrowh_harness/configs/runtimev2.toml",
  conversation_db_directory: "D:/hhdatabase",
  protocol_registry_path: "D:/homegrowh_harness/configs/model_protocol.json",
  access_options: [
    { id: "none", filesystem_access: "read_write", network_access: "none" },
    { id: "internet_client", filesystem_access: "read_write", network_access: "internet_client" },
  ],
  // Mandatory: Host-native repo.json lease; revalidate permission under lock.
  acquire_access: ({ repository_file, runtime_config_path, selected_access }) =>
    hostAccessLease.acquire(repository_file, runtime_config_path, selected_access),
  context_prompt: "Optional trusted Host workspace prompt",
})

await session.send({
  type: "send", id: "chat-input-1", text: "Hello",
  conversation_id: "conversation-123",
  items: { model_id: "configured-model-id", access: "none", reasoning_effort: "high" },
}, {
  push(...events) {
    // Caller owns ordering, storage and downstream subscription. These are
    // native parsed EventPort events, NOT UI transcript rows or SSE fragments.
    return nativeEvents.push(...events)
  },
})
```

## Luồng chạy

1. Validate Send và quyền theo `access_options`. Đọc `repo.json` thuộc
   conversation để xác nhận quyền UI **đã được Host metadata lưu**.
   Trước khi đăng ký native, Host phải cấp `acquire_access`: lấy file lock
   độc quyền, xác nhận lại permission dưới lock và giữ lease qua toàn bộ
   Session (như TUI). Session không tự cấp hay sửa quyền. Native V2 không thực thi
   `filesystem_access:read_only`, nên trường hợp này được từ chối.
2. `registry.resolve("session.runtime")`,
   `registry.resolve("session.model")`,
   `registry.resolve("database.events")` theo **Plugin Service Result
   envelope** hiện tại; resolve diễn ra khi Send bắt đầu, không lúc khởi tạo.
3. `session.model.list_models` xác nhận model/reasoning của Send.
   **Không gọi `set_active_model`** (thay đổi global settings). Model và
   reasoning của mỗi Send được giữ riêng trong config.
4. `database.events.append` lưu user, `materialize_normalized_history`,
   `read_normalized_history`, `get_session_current` lấy canonical history
   như TUI. Không dựng lịch sử từ UI buffer.
5. `session.runtime.build_session_config` bằng registry; override
   `model.reasoning_effort`, `runtime.network_access`, trusted context
   của chính request. Mỗi conversation có ID riêng làm Terminal owner.
6. `open_persistent_runtime` → `register_session` →
   `declare_request` → `start_request` → `request_status` /
   `approve_tool` → `complete_request`. Vòng tool giữ nguyên trách nhiệm
   native Session V2, không chạy tool trong Host.
7. Một reader lấy `stream_event`, gọi `parse_event`, đẩy **mọi** event
   vào buffer theo thứ tự, không lọc provider/tool/ready/command events.
   Đến `close` thì reader kết thúc tại `command_finished` của chính lệnh
   close, sau đó `release_persistent_runtime` để owner có thể reuse.
   Lỗi dẫn đến `close_runtime`; không chạy lại bên ngoài sandbox.

Các Send khác `conversation_id` chạy đồng thời. Trùng conversation đang
chạy trả `state_error` thay vì tranh một native owner. Caller giữ buffer
và vòng đời của nó; thư viện không giữ bản sao event, không gọi UI và không
điều phối navigation. Lỗi giữ cấu trúc HHError 6 trường và bảo toàn lỗi gốc.

## Runtime state trong context

Không còn snapshot terminal/TODO được giữ trong RAM để đưa vào model context.
Mỗi Request dùng context prompt cố định; `todowrite` và terminal tools vẫn
phát tool result/event bình thường qua Session V2 và hệ thống hiển thị.

## Kiểm tra

```powershell
cd D:\homegrowh_harness\host\desktop\package\session
npm install
npm run verify
```

Test Node kiểm tra hợp đồng Plugin Service bằng registry/handle giả lập,
bao gồm tool loop, đồng thời nhiều conversation, toàn vẹn stream,
cleanup lỗi và quyền. **Không phải test native end-to-end**;
để tích hợp thực phải cung cấp Plugin Service và metadata conversation đang
tồn tại, sau đó nối caller event buffer vào nơi lưu/render của Desktop.
Module này chưa thay đổi pipeline UI/Host đang chạy.


## Config diagnostic handoff

`SessionOptions.on_session_config(config)` is an optional async Backend-owned
handoff. It receives an isolated clone of the final config after per-Send
permissions/routes/context have been applied and the access lease validated.
Session awaits it exactly once before opening native, not once per tool-loop
Request. Failure preserves the original error and releases the lease. Preflight
Cancel can interrupt a pending handoff without registering a native Session.
Chat Workspace uses it to commit its redacted `session_config` diagnostic row;
that row is not appended again by the EOF event dispatcher.
