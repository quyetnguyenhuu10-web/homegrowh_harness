# Terminal và provider tool result: hai vòng đời không được nhập làm một

> Tài liệu giải thích bất biến kiến trúc của Session V2 và Terminal Runtime. Đây
> không phải đề xuất để Terminal tự đẩy kết quả vào lịch sử model. Nguồn contract:
> [`CONTRACT.md`](../CONTRACT.md), mục **Streaming request và cấp phép tool** và
> **Desktop tool-event delivery**.

## 1. Vấn đề thực tế

Một lệnh terminal tương tác có thể còn chạy trong khi agent đã tiếp tục tool loop:

```text
Provider Request A
    model tạo tool_call_id = call-17: TerminalRun(pty=true, commands=["..."])
    Session cấp phép -> Terminal Runtime tạo terminalId=T, commandId=1
    tool_result(call-17): {batch:true, commands:[{terminalId:T, commandId:1, status:running, logPath:...}]}
    Request A khép lại đúng trình tự tool call/result

Provider Request B/C/...
    model đọc file, sửa code, gọi nhiều tool khác; command 1 vẫn chạy

Native command 1 hoàn tất, PTY có thêm output
    -> runtime cập nhật trạng thái và log của (T,1)
    -> UI có thể cập nhật giao diện terminal
    -X-> KHÔNG tự chèn tool_result mới vào model history
```

Tool result ban đầu **đã được trả hợp lệ** cho `call-17`; việc command C hoàn tất
sau đó không tạo ra một tool call mới. `terminalId` và `commandId` định danh
resource/command native, **không phải** `tool_call_id` mà provider dùng để ghép
tool call với tool result. Một tool result đến muộn nhưng không có call tương ứng
có thể làm history không hợp lệ, khiến provider từ chối request tiếp theo.

Không thể giải quyết bằng cách tự sinh một tool call giả để hợp thức hóa result:
đó là giả mạo quyết định của model, gây khó kiểm soát quyền cấp phép, thứ tự
history và trách nhiệm của Session. Cũng không thể sửa input của provider Request
đã declare hoặc đang streaming để nhét output đến muộn.

## 2. Phân định owner và vòng đời

| Đối tượng               | Định danh / owner                                   | Khi nào kết thúc hoặc được ghi nhận?                                                             |
| ----------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Provider Request        | Session V2 và request/turn ID                       | Request có snapshot input cố định; không nhận bổ sung lịch sử từ một command đến muộn.           |
| Model tool call/result  | `tool_call_id`, Session V2 cấp phép và đối chiếu    | Mỗi result ứng với lời gọi đã tồn tại; result ban đầu của TerminalRun có thể là `running`. |
| Native terminal command | `terminalId` + `commandId`, Terminal Runtime sở hữu | Có thể sống qua nhiều Request/Send hoặc qua lúc đóng Session; log và completion riêng.           |
| UI terminal stream      | Conversation/terminal/command ID, kênh hiển thị/ACK | Có thể cập nhật theo PTY mà không trở thành model history hay bằng chứng Session kết thúc.       |

**Bất biến:** Native completion, log append, PTY frame, UI event hay DB commit
**không tự chuyển thành tool result**. Chỉ một tool call hợp lệ do model chủ động
phát ra, được Session cấp phép và có ID tương ứng, mới đưa dữ liệu terminal được
truy vấn vào context của Request tiếp theo. Không tái sử dụng `tool_call_id` cũ,
không synthesize tool call thay model, không push tool result bất đồng bộ vào
history. UI và model history là hai kênh khác nhau.

Không còn cơ chế lấy snapshot terminal/TODO để chèn vào model context.
Trạng thái terminal vẫn được quản lý bởi native terminal runtime; model
chỉ nhận dữ liệu khi chính nó gọi công cụ tương ứng và Session cấp phép.

## 3. Vì sao không tự nhét PTY output vào context?

PTY/ConPTY phục vụ **terminal tương tác**, không phải một stream text thuần:

- ANSI/VT escape điều khiển màu, con trỏ, clear line, màn hình và redraw.
- `\r` có thể ghi đè dòng tiến độ; một frame không nhất thiết là một dòng/lệnh.
- Output được gửi theo chunk, có thể dở dang hoặc lặp lại do render tương tác.
- Lượng log không giới hạn bởi nhu cầu hiện tại của model; tự nhồi sẽ gây nhiễu
  đọc hiểu và tốn token mà không giải quyết được vấn đề call ID.

Vì vậy native log vẫn được lưu theo command; UI tự dựng terminal từ event và
trạng thái native. Khi agent thật sự cần kết quả, nó gọi `TerminalManager` để
kiểm tra danh sách/trạng thái command, sau đó dùng `read` với `logPath` tương
ứng. Đó là **một tool call mới** có ID do provider tạo; chỉ phần output được
truy xuất lúc ấy mới đi qua đường tool result bình thường. Không tự thay đổi
raw log hoặc coi text đã lọc ANSI là bằng chứng command đã hoàn tất.

## 4. Chọn chế độ thực thi phù hợp

| Chế độ                 | Completion wait và kết quả                                                                                                                                                              | Dùng khi                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `pty: false`           | Pipes stdin/stdout/stderr, chờ native completion tối đa **300000 ms**. Kết thúc sớm thì trả ngay; hết hạn trả `running` **không kill** command. `yield_time_ms` bị bỏ qua.              | Lint, test, build và lệnh không tương tác; ưu tiên để agent nhận kết quả cuối trong chính tool call. |
| `pty: true` (mặc định) | ConPTY; `yield_time_ms` là thời gian chờ tối đa **0–300000 ms**, mặc định **0** (trả gần như ngay), hoặc trả sớm khi native completion. Command tiếp tục chạy khi kết quả là `running`. | Tác vụ tương tác, tiến trình dài, cần theo dõi output theo thời gian thực.                           |

`TerminalRun` luôn nhận `commands` gồm 1–32 phần tử. Mỗi phần tử **tạo một
terminalId mới**, có duy nhất một native command (`commandId=1`), log DB và
completion riêng. `terminalId` trong arguments chỉ là mẫu shell/workdir/PTY,
không dùng lại terminal cũ hoặc quyền PSEC của nó. **Thời gian chờ chỉ có một ngân sách cho
toàn batch**, không tính lại cho mỗi command: với PTY là `yield_time_ms`; với
pipes là hạn tối đa 300000 ms. Hết hạn không tự kill các command còn chạy.
Để tương tác với tiến trình PTY đang chạy, gọi `TerminalInput` với chính xác
`terminalId` và `text` (kèm ký tự xuống dòng nếu cần); không truyền `commandId`.
Trả `queued` chỉ xác nhận việc đưa bytes vào stdin queue; `TerminalInput`
không tạo process, không đổi quyền và không tạo tool result terminal mới.

Lưu ý: `pty: false` không có nghĩa lệnh chắc chắn hoàn thành trước khi tool
trả result; hạn 5 phút vẫn có thể hết. `pty: true` cũng **có thể chờ** nếu
`yield_time_ms > 0`, không phải luôn tức thì.

## 5. Quy tắc cho Session, agent và UI

1. **Session V2** chỉ ghi tool result theo tool call đã được cấp phép, đúng ID;
   không thêm message giả, không nhận kết quả PTY đến muộn như tool result mới.
2. **Terminal Runtime** giữ state, native completion và log gắn đúng
   `terminalId`/`commandId`; command kết thúc không tự đánh thức model hay
   tái mở tool call cũ.
3. **Agent** dùng `pty: false` cho lệnh không tương tác khi phù hợp. Nếu kết quả
   là `running`, muốn xem trạng thái/output thì chủ động gọi tool mới; không
   suy luận completion từ việc tool call đã trả về.
4. **UI/Backend** có thể nhận PTY frame đến trước hoặc sau tool result, nhưng
   chỉ chốt trạng thái terminal khi có tín hiệu hoàn thành/ACK phù hợp đúng
   native command; không dùng tool result làm dấu hiệu kết thúc command.
5. **Lỗi/timeout** giữ đường kết quả của đúng tool call, không biến việc command
   hoàn thành muộn thành một tool call/result mới, và không tự ý kill tiến trình
   chỉ vì đã hết ngân sách chờ quan sát.

Đối chiếu thêm: [`CHAT_WORKSPACE_RENDERER_BACKEND.md`](CHAT_WORKSPACE_RENDERER_BACKEND.md)
(vòng đời UI/Backend), [`VERIFICATION.md`](VERIFICATION.md) (kiểm thử terminal),
và schema đang áp dụng ở `package/tools/src/tool_groups/standard.json`.
