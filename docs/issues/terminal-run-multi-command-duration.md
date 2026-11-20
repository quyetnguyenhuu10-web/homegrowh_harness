# TerminalRun nhiều lệnh: thời gian từng lệnh bị thay bằng thời gian toàn tool sau khi hoàn tất

**Trạng thái:** Đã đóng — người dùng xác nhận nghiệm thu ngày 16/11/2026.

**Ngày ghi nhận:** 15/11/2026.

**Ngày đóng:** 16/11/2026. Người dùng đã xác nhận nghiệm thu và yêu cầu đóng issue.

**Phạm vi đã xử lý:** `TerminalRun` nhận nhiều command trong một tool call, cả các dòng command con tách ra và đường render batch; có bảo vệ khi command kết thúc muộn và khi khôi phục lịch sử. Chưa xác nhận thêm các trường hợp UI nhóm nhiều tool call độc lập.

## Triệu chứng người dùng báo

- Trong lúc các command chạy, thời gian hiển thị ở **từng command** ban đầu có vẻ chính xác, riêng biệt.
- Sau khi chạy xong, các mốc thời gian của những command đó bị thay đổi và trở thành **cùng một giá trị thời gian tổng của tool/batch**.
- Đây là lỗi **hiển thị thời gian** được báo cáo; chưa có bằng chứng kết luận dữ liệu timestamp trong native runtime hay DB cũng bị ghi sai.

## Kết quả mong đợi

- Mỗi command được xác định bằng đúng native command identity và hiển thị **thời lượng thực thi riêng** của command đó.
- Command đã hoàn tất phải **đóng băng thời lượng riêng tại thời điểm kết thúc**; không tiếp tục tăng hoặc bị thời lượng toàn tool ghi đè.
- Nếu có hiển thị thời gian tổng của tool/batch, giá trị đó chỉ dành cho **tiêu đề tổng**, không thay cho thời gian từng command.
- Khi chuyển trạng thái running → completed, nhận kết quả muộn, phục hồi lịch sử hoặc mở lại hội thoại, thời lượng riêng vẫn không thay đổi.

## Kịch bản tái hiện và kiểm tra hồi quy

1. Gọi `TerminalRun` với ít nhất hai command có thời gian chạy khác nhau, ví dụ một lệnh ngắn và một lệnh kéo dài vài giây.
2. Quan sát thời gian riêng hiển thị của từng command khi chúng đang chạy.
3. Đợi tất cả command hoàn tất và tool/batch chuyển sang trạng thái completed.
4. So sánh thời gian của từng command trước/sau chuyển trạng thái và so với thời gian tổng của tool.
5. Thử cả hai cách trình bày: nhiều command **trong cùng một tool call** và dạng **batch tool** nếu được hỗ trợ; chưa khẳng định cả hai đều lỗi.
6. Kiểm tra thêm khi đóng/mở hội thoại hoặc khôi phục từ DB để biết lỗi chỉ xuất hiện lúc render live hay cả sau restore.

**Dấu hiệu tái hiện thành công:** Các command có thời lượng chạy khác nhau nhưng sau khi hoàn tất lại cùng hiển thị một thời gian bằng tổng thời gian của tool/batch.

## Nguyên nhân đã xác định

Đã xác nhận bằng kiểm thử trình bày (2 command có thời gian 2s và 7s, tool cha 10s):

1. `package/chat-ui-react/src/presentation/tools/terminal/render_terminal.tsx`:
   - Trước bản sửa, `TerminalBatch()` chuyển `seconds: payload.seconds` vào **mọi** `TerminalCommand` con. Kết quả là các command cùng nhận thời gian tool cha.
   - `TerminalCommand()` dùng `payload.seconds` làm thời gian hiển thị.
2. `package/chat-ui-react/src/presentation/chat_container/container.public.tsx`:
   - Phần render tool tính `elapsed` từ `item.lifecycle.startedAtMs` đến `item.lifecycle.finishedAtMs` (hoặc thời điểm hiện tại nếu đang chạy).
   - Trước bản sửa, phần render `TerminalRun` có thể truyền thời lượng dựa trên lifecycle của **tool tổng** vào các command con. `tool_group_scroll.tsx` cũng sao chép `finishedAtMs` của cha cho mọi dòng con.
3. Command đã chạy xong vẫn có thể có kết quả stream sau thời điểm tool trả result; khi đó cần giữ timestamp riêng đi qua projection và replay, không suy ra từ elapsed của tool cha.
4. **Hồi quy khi chạy live (16/11/2026):** lúc `TerminalRun` đã được cấp `terminalId` nhưng chưa có timestamp/result chính thức, `RenderToolRow` bỏ qua nhánh Terminal chuyên biệt vì `elapsed === undefined`. Nhánh bị bỏ qua cũng là nơi gắn `finishEarly.toolCallId`, làm nút feedback mất điều kiện cần thiết. Đồng thời `TerminalCommand` luôn hiển thị `Đã chạy lệnh` khi không có `seconds`, kể cả `payload.status === "running"`.

## Thay đổi đã thực hiện

- `package/sessions_v2/src/tool/terminal/process.h` và `process.cpp`: ghi `startedAtMs` và `finishedAtMs` **cho từng tiến trình native**, trả về trong kết quả status, không phụ thuộc deadline của batch.
- `package/sessions_v2/src/tool/terminal/broker.cpp`: đưa hai timestamp của mỗi lệnh vào đúng `result.commands[index]`.
- `package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.tsx`: tách lifecycle từng command theo timestamp của chính nó; không sao chép `finishedAtMs` hoặc `seconds` của tool cha.
- `package/chat-ui-react/src/presentation/chat_container/container.public.tsx`: không hiển thị thời lượng cha như thời lượng riêng của nhiều command cũ không có timestamp; chỉ chấp nhận fallback có đánh dấu gần đúng cho trường hợp đúng một command.
- `package/chat-ui-react/src/presentation/tools/terminal/render_terminal.tsx`: đường render batch tính `seconds` theo timestamp từng command, không gán `payload.seconds` cho tất cả.
- **Tương thích lịch sử cũ (16/11/2026):** Khi native result của `TerminalRun` có đúng một command nhưng chưa có timestamp riêng, UI lấy khoảng thời gian từ lifecycle của tool và hiển thị `khoảng Ns` (English: `about Ns`) để phân biệt giá trị gần đúng. Với nhiều command thiếu dữ liệu thời gian riêng, tiếp tục không hiển thị thời gian sai giống nhau cho mọi lệnh; không sửa DB cũ và không tự tạo timestamp giả.
- `package/chat-workspace/src/backend/display_projection.ts`: thu nhận `terminal_exited` để cập nhật thời điểm command kết thúc sau khi tool result đã trả về; bảo tồn timestamp khi cập nhật stream và khi xây lại cache lịch sử.
- **Sửa hồi quy live (16/11/2026):** `RenderToolRow` luôn dùng đường render Terminal ngay cả khi `elapsed` chưa có; tách hoàn toàn việc chuyển `finishEarly.toolCallId` khỏi điều kiện có đồng hồ. `TerminalCommand` dựa vào `payload.status` để chọn `Đang chạy lệnh` hay `Đã chạy lệnh` khi thiếu số giây.
- `package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.ts`: giữ thời điểm `terminal_started` theo đúng `terminalId` để hiển thị **đồng hồ live gần đúng** trước khi có result native. `tool_group_scroll.tsx` chỉ dùng timestamp này cho command đã cấp native ID, hiển thị `khoảng Ns`; timestamp chuẩn trong result native thay thế khi có.
- Không mở rộng quyền feedback: chỉ `pty=false`, chưa giao kết quả tool cho model, Send còn active và có binding đúng `toolCallId + terminalId` mới có thể gửi. Tiến trình native còn chạy **sau khi kết quả tool đã giao** không có quyền gửi ngược vào lượt model trước đó.

## Kết quả xác minh

- `bun test test/terminal-command-duration.test.tsx test/terminal-duration-projection.test.ts test/terminal-feedback-icon.test.tsx test/terminal-live-feedback-projection.test.ts`: **9/9 PASS**. Bao gồm trường hợp 2s/7s khác thời gian cha 10s, một command xong trước, hoàn tất muộn, replay, lịch sử cũ, nhãn running khi thiếu đồng hồ, giao đúng quyền feedback cho command được cấp native ID, và không giao quyền sau tool result.
- `npm run typecheck` và `npm run build` tại `package/chat-ui-react`: **PASS**.
- `npm run typecheck` tại `package/chat-workspace`: **PASS**.
- `npm run build` tại `package/chat-workspace/internal/event_dispatcher`: **PASS**.
- `node scripts/build-desktop.mjs`: **PASS**.
- `cmake --build build --config Debug --target sessions_v2 --parallel 1`: **PASS**, build lại native code có timestamp.
- `cmake --build build --config Debug --target sessions_v2_terminal_test --parallel 1` và `ctest --test-dir build -C Debug -R '^sessions_v2_terminal$'`: **1/1 PASS**.
- Architecture gate: **0 chẩn đoán**, không tăng.
- Giới hạn kiểm thử: `sessions_v2_terminal_one_per_command_integration` chưa biên dịch do bài test cũ vẫn dùng `sessions_v2::ErrorException` và constructor `TerminalBroker` đã đổi API trước đó. Đây là blocker xác minh E2E native chuyên biệt, không được coi là PASS.

## Ghi chú phạm vi và kiểm thử còn có thể mở rộng (không chặn nghiệm thu)

- Kiểm tra thực tế trong Desktop mới khởi động lại với ít nhất hai command có thời lượng khác nhau, gồm `pty=true` và `pty=false`.
- Xác nhận sự kiện hoàn thành muộn từ resident terminal runtime đi tới DB/UI của một phiên thực tế, không chỉ qua projector unit test.
- Cập nhật test native `sessions_v2_terminal_one_per_command_integration` để phù hợp API injection hiện hành, chạy lại E2E.
- Nếu người dùng thấy lỗi chỉ với **nhóm nhiều tool call độc lập** (không phải `TerminalRun.arguments.commands`), bổ sung một kịch bản tái hiện riêng.

**Kết luận:** Đã đóng theo xác nhận nghiệm thu của người dùng. Các giới hạn kiểm thử nêu trên vẫn được ghi nhận, không được hiểu là các bài kiểm thử chưa chạy đã PASS. Nếu phát hiện lỗi mới ngoài phạm vi đã nghiệm thu, lập issue riêng.
