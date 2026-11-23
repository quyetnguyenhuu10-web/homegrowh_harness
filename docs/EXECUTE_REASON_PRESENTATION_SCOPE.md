# Execute `statusMessage`: hợp đồng UI, gom nhóm và tương thích lịch sử

## Mục tiêu

Hiển thị **thông báo ngắn gọn cho người dùng biết AI đang làm gì** từ tham số `statusMessage` ở **top-level**
của `Execute`. Đây chỉ là thông tin trình bày; không phải tool mới, chỉ thị
thực thi, trường của từng child, hay một quyền được cấp.

Ví dụ lời gọi:

```json
{
  "statusMessage": "Đang kiểm tra cấu trúc dự án",
  "calls": [
    { "id": "inspect", "tool": "read", "data": { "reads": [{ "filePath": "package.json" }] } }
  ]
}
```

- `statusMessage` thuộc **parent Execute**; không thuộc `calls[].data`.
- Các lời gọi `Execute` **mới bắt buộc** phải có `statusMessage` hợp lệ, dài tối đa
  500 ký tự. Schema, Native Session V2 và Chat Workspace dispatcher đều
  kiểm tra `statusMessage`; chỉ giữ `calls[]` làm tham số gửi đến tool con.
- Lịch sử DB **không có statusMessage/reason** vẫn đọc được bằng UI child-only cũ.
  Bản ghi đã lưu với top-level `reason` vẫn được Tool Status đọc **chỉ để hiển thị**;
  Execute mới bắt buộc `statusMessage`, không nhận lại tham số cũ.
- Nội dung hiển thị phải giữ đúng ý nghĩa text do model cung cấp; escape như
  text không tin cậy. Không diễn giải thành kết quả hay trạng thái thành công.

## Hướng dẫn cho AI: dùng lại status khi đang làm cùng việc

- `statusMessage` là **mô tả hoạt động đang diễn ra** cho người dùng, không phải lời giải thích nội bộ vì sao gọi tool, không phải dự đoán kết quả. Ví dụ: `Đang kiểm tra cấu trúc dự án`.
- Khi một hoạt động cần **nhiều Execute liên tiếp**, **dùng lại chính xác statusMessage cũ** (bao gồm cách viết). Không cần nghĩ ra các câu khác nhau để làm mỗi lần gọi tool trông như một nhiệm vụ mới. Trùng status là **hợp lệ và được khuyến khích** khi hoạt động vẫn là một.
- Chỉ đổi `statusMessage` khi chuyển sang một hoạt động thực sự khác. Trong một chuỗi tool liên tiếp, UI nhóm các status bằng nhau sau khi trim khoảng trắng đầu/cuối; group được giới hạn bởi ranh giới lượt/hội thoại.
- Ví dụ: ba batch đọc các tệp A-C, D-F, G-J đều dùng `statusMessage: "Đang kiểm tra cấu trúc dự án"` và được hiển thị thành **một header chứa toàn bộ tool con**.
- `statusMessage` không ảnh hưởng thứ tự, quyền, kết quả hay dữ liệu `calls[]`; mỗi Execute giữ parent/child ID độc lập dù UI gộp tiêu đề.

## Căn cứ từ code

1. `package/tools/src/tool_definitions.json` công bố top-level `statusMessage`
   **required** cùng `calls`; `plugins/native-mcp/src/server.public.ts`
   yêu cầu `statusMessage` trước khi dispatch tool mới. Nó không truyền xuống các
   tool con và không làm thay đổi quyền/cơ chế dispatch.
   `package/sessions_v2/src/tool/execute_batch.cpp` và
   `package/chat-workspace/src/backend/tool_dispatch.public.ts` **cũng phải**
   validate cùng dạng `{statusMessage,calls}`. Thiếu sự đồng bộ này sẽ khiến
   Native trả `Execute requires exactly calls:array` và không sinh child.
2. `package/chat-workspace/internal/session/src/session.public.ts` đọc
   `routedArgs.calls` để xử lý Execute, quyền và các tuyến đặc biệt. Đường này
   **giữ nguyên**; không chuyển sang dùng `statusMessage` để ra quyết định.
3. EventPort có `tool_snapshot.data.tool_call.function.arguments` của
   parent `Execute` (chuỗi JSON hoặc object), vì vậy nguồn để lấy
   `statusMessage` **đã có trong sự kiện hiện hữu**. Các child đã có
   `tool_batch_snapshot` / `tool_batch_result` độc lập và
   `batch_parent_call_id`.
4. `lib/tool-status/src/tool_status.public.ts` nhận parent `tool_snapshot`
   có `statusMessage` hợp lệ và ánh xạ thành `execute_reason` payload trong
   `lib/tool-status/tool_status.json`. Parent `tool_result` vẫn được bỏ qua
   để không render lại aggregate, `modelText`, hoặc trạng thái thành công giả.
5. `package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.ts`
   và `package/chat-workspace/src/backend/display_projection.public.ts`
   đang sử dụng kết quả `parser.parse()`/`parser.project()` để tạo row,
   kể cả phát trực tiếp và phục hồi lịch sử. Vì vậy chỉ được mở rộng hợp đồng
   projection hiện có; **không viết một pipeline khác trong Chat**.
6. `package/chat-ui-react/src/presentation/chat_container/container.public.tsx`
   có `renderTool()` và `RenderToolRow()`; SDK nhận payload đã được
   project, không đọc trực tiếp provider/tool call.

## Phạm vi triển khai

| Chủ sở hữu / nơi sửa | Công việc |
| --- | --- |
| `lib/tool-status/tool_status.json` và `lib/tool-status/src/tool_status.public.ts` | Nhận diện **parent** `Execute` từ sự kiện chuẩn; trích xuất và validate `arguments.statusMessage`; ánh xạ thành payload **chỉ hiển thị**. Không làm thay đổi cách parse/project các child. |
| `lib/tool-status/src/tool_status.contract.ts` (nếu cần) | Cập nhật kiểu cho payload/snapshot trình bày, không đổi identity hoặc quyền thực thi. |
| `package/chat-ui-react/src/presentation/tool_renderer.types.ts`, `package/chat-ui-react/src/presentation/chat_container/container.public.tsx`, `execute_reason_group.ts`, `tool_group_scroll.tsx` và CSS presentation | Hiển thị `statusMessage` như header của **nhóm tool con**. Nhiều parent cùng `statusMessage` được gộp một header, mỗi parent ID vẫn gắn đúng các child của mình. Mỗi statusMessage có `ToolGroupScroll` riêng, không hiển thị thống kê toàn cục cho đường mới. |
| Kiểm thử đúng owner của Tool Status và SDK renderer | Kiểm tra cả snapshot trực tiếp, lịch sử phục hồi, lời gọi cũ không có `statusMessage`, và bảo toàn child rows. |
| `package/sessions_v2/src/tool/execute_batch.cpp`, `package/chat-workspace/src/backend/tool_dispatch.public.ts` | Đồng bộ validator **đầu vào parent Execute mới** với schema; tuyệt đối không đưa statusMessage vào `calls[].data`, không thay đổi quyền hoặc cơ chế chạy child. |

**Không thay đổi:** `Tool Executor`, `event_dispatcher`,
`display_projection`, Message Hub,
storage/schema database, provider protocol, permission/approval, định tuyến
tool, trình tự gọi tool, cơ chế kết quả, hoặc tái cấu trúc Chat Workspace.
Ngoại lệ do yêu cầu mới: **schema và validator của Execute**, bao gồm
validator C++ trong Session V2, được đổi sang required `statusMessage` cho lời gọi
mới. Thay đổi C++ **cần build Native và cập nhật binary được chạy thực tế**;
build SDK/UI đơn thuần không đủ. Không thêm event, tool call, hoặc row thay
thế child.

Lời gọi `Execute` vẫn chỉ thực thi `calls[]`. `statusMessage` là metadata trình bày độc lập:

```text
Model → Execute({ statusMessage, calls })  // lời gọi mới
                │             │
                │             └─ Chat Session V2 → calls[] → Tool Executor
                │                                     └─ tool_batch_* → child renderer cũ
                └─ parent tool_snapshot (đã có sẵn)
                      └─ Tool Status projection → SDK group by statusMessage
                              └─ ToolGroupScroll riêng cho child mỗi statusMessage
```

## Quy tắc trình bày và vòng đời

- `statusMessage` được trích từ parent snapshot (không suy đoán từ child). UI chỉ
  gắn child khi `callId` của nó chứa **đúng parent call ID** qua
  `<parent-id>/child/<child-id>`; không lấy statusMessage của tool gần nhất.
- Trong một **run tool liên tiếp**, các parent có chuỗi `statusMessage` giống nhau
  sau khi trim khoảng trắng đầu/cuối cùng chia sẻ **một header**. Child mới
  được nối vào chính nhóm đó, kể cả khi được gửi trong Execute mới. Không
  sinh Goal/đường dọc/header thứ hai cho statusMessage trùng. Khác statusMessage có nhóm riêng.
- Nhóm theo statusMessage chỉ tồn tại bên trong một run; không gộp xuyên qua user/
  assistant reply hay ranh giới phân trang, tránh chuyển tool sang ngữ cảnh khác.
- **Goal có chuyển động** chỉ áp dụng cho status chứa parent Execute **mới nhất**
  của run tool ở cuối transcript đang hiển thị. Khi có Execute tiếp theo, Goal
  trước chuyển thành icon Lucide tĩnh; nếu nhiều Execute có cùng statusMessage
  và được gộp vào một header, chỉ header đó tiếp tục có chuyển động. Khi xuất
  hiện Thinking, Reply, User mới hoặc bằng chứng session_duration cuối Send,
  tất cả Goal trở về tĩnh. Pane phân trang ẩn không chạy animation.
- Chuyển động vải cờ sử dụng hình học từ demo đã duyệt, chỉ tác động vào phần
  vải: cột, hai vòng Goal, vị trí icon 18px và rail giữ nguyên. Toàn bộ màu
  nét/mặt vải là `currentColor`, nhận `--chat-tool-color` của Personalization,
  **không dùng màu hồng riêng của demo**. Khi tab bị ẩn, icon ra ngoài viewport
  hoặc `prefers-reduced-motion: reduce`, vòng requestAnimationFrame được dừng.
  Trạng thái active chỉ phục vụ trình bày, không quyết định quyền hay tiến trình
  Native và không tạo thêm sự kiện/DB row.
- `ToolGroupScroll` chỉ áp dụng **trên child của từng statusMessage**. Nhóm tool
  legacy/direct không có statusMessage tương ứng giữ nguyên đường ToolGroupScroll cũ.
- Một chuỗi tool liên tiếp được bọc trong **một** transcript row
  `execute-status-tool-run`, sở hữu duy nhất khoảng cách ngoài với Thinking/Reply
  qua `--tool-group-boundary-gap` (12px). Các `ToolGroupScroll` lồng trong chuỗi,
  kể cả tool legacy xen giữa, có khoảng cách ngoài bằng 0; status cuối không có
  margin thừa. Giữa các status khác nhau giữ khoảng cách 13px để phân biệt hoạt
  động. Các quy tắc User→AI (8px) và AI→User (36px) vẫn áp dụng ở cấp ngoài.
- Với chuỗi **Reply → Execute → Execute → Reply**, ngoài 12px của hàng Reply,
  status đầu **không cộng thêm** 9px padding của run và 9px padding của label.
  Goal đầu và rail được dời cùng 18px, không lệch hàng. Regression test dùng
  Chromium đo **chữ reply → chữ status đầu = chữ tool cuối → chữ reply sau**
  (13px với font hiện tại), không chỉ so hai thuộc tính CSS `padding-bottom`.
- Wrapper ngoài giữ `data-row-id` của đầu run để scroll/pagination đo đúng toàn
  bộ chiều cao run; nhiều Execute cùng status, nhiều status khác nhau và các
  tool legacy liên tiếp đều không tạo thêm ranh giới tool-to-AI. Run tách bởi
  Reply hoặc ranh giới trang vẫn độc lập, không gộp geometry qua trang.
- Parent bị Native từ chối **trước khi có child** không phải một tool group:
  không hiển thị header/Goal/đường dọc rỗng. Khi stream nhận child đầu tiên,
  header của nhóm mới được hiển thị. Đây cũng là hành vi trong demo.
- Child tool vẫn là các row độc lập theo identity và thứ tự cũ, với toàn bộ
  kết quả/ảnh/PTY/lỗi và hành vi click như trước.
- Không thêm một tool `Execute` thực thi phụ, không lấy text từ
  `modelText`, nội dung trả về của child hay câu trả lời cuối.
- Parent `tool_result` vẫn bị bỏ qua; metadata parent không được hiển thị
  dưới dạng một tool đang chạy, không có sweep/timer thành công giả.
  Vòng đời/animation thực thuộc mỗi child, theo contract cũ.
- Với `statusMessage` vắng mặt, mọi hành vi và giao diện giữ nguyên như trước.
  Một lỗi **chỉ thuộc projection UI** không được làm mất các child đã được
  Session chấp nhận; tuy nhiên lời gọi `Execute` có arguments sai schema
  vẫn phải bị validator hiện có từ chối (không tự vượt qua fail-closed).

## Tiêu chí nghiệm thu

1. Parent `Execute` có `statusMessage` hợp lệ: header trạng thái xuất hiện một lần
   cho từng statusMessage khác nhau; các child `tool_batch_*` vẫn ở renderer gốc.
2. Parent không có `statusMessage`: không có hàng mới và không regress UI cũ.
3. Parent `tool_result` không tạo aggregate/bubble `Execute` thứ hai,
   không in `modelText` vào UI, không làm sai trạng thái.
4. Kiểm tra replay/history và event lặp, cùng statusMessage khác parent: một header,
   tất cả child chính xác theo call ID, không trùng child/đường kẻ.
5. Kiểm tra text đặc biệt/HTML: hiển thị dạng text an toàn; không có lệnh,
   permission, request mới phát sinh từ UI.
6. Kiểm tra regression: native child counts, status, tool order,
   `calls[].data` và hành vi thực thi giữ nguyên.
7. `parser.hasTool("Execute") === true` chỉ chứng minh có mapping metadata;
   `parser.parse(parent snapshot)` với statusMessage vắng/không hợp lệ vẫn là `null`.
   Parent không trở thành một tool thực thi mới. Schema mới thì fail-closed.

## Ranh giới triển khai

Phần nhóm lý do được triển khai ở Tool Status + SDK render. Việc đổi schema
và validator được người dùng ủy quyền riêng cho lời gọi mới; tuyệt đối không
chạy lại validator đó khi phát lại DB cũ. Không thêm logic mới vào Session,
dispatcher, storage hay các cơ chế thực thi/phân quyền.
