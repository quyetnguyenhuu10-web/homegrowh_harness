# Markdown-it: chứng nhận fence và diff Markdown khi stream

## Phạm vi chứng minh

Mã chạy thật: `../src/chat_container/markdown.tsx`, các API `stableMarkdownFences`, `markdownRenderBlocks`, `diffMarkdownBlocks`, `createMarkdownBlockPipeline`.
Mô hình và định lý Lean: `MarkdownFence.lean` + `MarkdownBlockDiff.lean` (Lean **4.35.0**).
Kiểm thử parser thật: `../test/markdown-fence.test.tsx` + `../test/markdown-block.test.tsx`.

**Bất biến đã chứng minh trong Lean:** với một scanner chỉ tiếp nhận **dòng vật lý hoàn chỉnh**, có trạng thái của fence chưa đóng, và chỉ phát chứng nhận sau dòng đóng hợp lệ, `closed(prefix)` luôn là **tiền tố** của `closed(prefix ++ suffix)`. Mỗi chứng nhận đã phát giữ nguyên vị trí mở, vị trí kết thúc và các dòng nội dung. Định lý:

- `valid_closing_sound`: những điều kiện bắt buộc của dấu đóng (cùng ký tự, đủ chiều dài, ≤3 khoảng trắng đầu dòng, không có nội dung sau dấu đóng, kết thúc LF).
- `step_preserves_closed`: thêm một dòng hoàn chỉnh không thể thay đổi chứng nhận cũ.
- `closed_fences_stable_under_append`: bất biến khi nối một số lượng dòng bất kỳ.
- `certified_block_survives`: mỗi chứng nhận cụ thể vẫn hiện diện nguyên vẹn sau khi nối hậu tố.

**Không được nói quá thành chứng minh của toàn bộ markdown-it.** Phần mã JS của `markdown-it` và plugin task list **không được dịch sang Lean**. `openFence`/`closeFence` là oracle trừu tượng trong mô hình. Bằng chứng Lean chứng minh tính đơn điệu của thuật toán scanner nếu khả năng nhận diện dòng đã hoàn chỉnh là nhân quả; các test đối chiếu xác nhận điều kiện nhận diện đối với parser thật trên corpus, **không** chứng minh tương đương cho mọi chuỗi Unicode có thể có.

## Toàn bộ cú pháp được xét như thế nào?

Không có một bộ parser Markdown thứ hai viết tay. Cùng một instance `markdown-it` đang dùng để xuất HTML sẽ chạy `markdown.parse` trước khi cắt. Vì thế các quy tắc block dưới đây được xét **đồng thời**: `table`, `code` (thụt đầu dòng), `fence`, `blockquote`, `hr`, `list`, `reference`, `html_block`, `heading`, `lheading` và `paragraph`.

Parser cũng xét `text`, `linkify`, `newline`, `escape`, `backtick`, `strikethrough`, `emphasis`, `link`, `image`, `autolink`, `html_inline`, `entity`; plugin `markdown-it-task-lists` đã bật. Bổ sung `markdown-it-ins` hỗ trợ cú pháp `++gạch chân++` bằng thẻ `<ins>` (được gạch chân). **Đây là mở rộng Markdown, không phải cú pháp underline mặc định của CommonMark; `__text__` vẫn là chữ đậm.** Cấu hình đang dùng là `html: false`, `linkify: true`, `breaks: false`.

Thuật toán **chỉ chứng nhận** các token `fence` **cấp cao nhất** (`level === 0`) thỏa mãn:

1. `token.map` chỉ tới dòng mở và dòng đóng **khác nhau**;
2. dòng đóng có ký tự LF đã nhận trọn vẹn (không cắt giữa `CRLF`);
3. dòng đóng chỉ gồm 0–3 dấu cách, ít nhất số backtick/tilde bằng dòng mở, và tùy chọn dấu cách/tab cuối dòng;
4. ký tự của dấu đóng giống ký tự của dấu mở;
5. bản nguồn không chứa CR đơn độc (vì markdown-it tự chuẩn hóa CR, làm lệch offset).

`start`/`end` là chỉ số UTF-16 của chuỗi nguồn nguyên bản, `end` là **exclusive**. `html` của token dùng cùng renderer đã cấu hình. Nếu thiếu điều kiện, trả về **không có chứng nhận** cho block đó; UI vẫn có thể render lại cả row bằng pipeline Markdown cũ. Các fence ở trong list/blockquote và khối mã thụt đầu dòng vẫn dùng fallback; không tự ý chốt HTML chứa ngữ cảnh cha.

Đặc biệt, một đoạn ` ```js\na\n``` ` (không có LF sau dấu đóng) **không được chốt**. Chuỗi sau đó có thể nối `oops`, làm dòng đóng thành văn bản trong code block. Tương tự, `[x][id]` đứng trước block có thể đổi thành link khi hậu tố khai báo `[id]: ...`. Do đó **không được đóng băng toàn bộ HTML của prefix** chỉ vì đã thấy một code fence ổn định.

## Những định dạng phổ biến: diff đúng, không đóng băng sai

`markdownRenderBlocks(source)` trả về các block cấp cao nhất, được chia bằng token thật của `markdown-it` (không viết thêm parser thủ công). Mỗi phần tử có `id`, `kind`, vị trí `start/end`, `html`, `marks`, `certified`.

- `paragraph`: **đậm**, *nghiêng*, ~~gạch ngang~~, `code inline`, `++gạch chân++` (HTML `<ins>`).
- `list`: gạch đầu dòng, danh sách có số và lồng nhau; task list `- [x]`, `- [ ]` có checkbox thật.
- `heading`, `blockquote`, `table`, `rule`, `code`: những định dạng block phổ biến còn lại.

**Quan trọng:** danh sách và checkbox **KHÔNG được đánh dấu `certified`**, kể cả khi có dòng trống ngay sau. Markdown-it có thể đổi tight list thành loose list khi bổ sung item mới; thậm chí `[x]: https://...` ở phía sau có thể thay đổi HTML bên trong checkbox, vì plugin task list hoạt động sau inline parser. `++...++` có thể đóng/mở lại khi nội dung còn đang stream. Một `paragraph` đã xong cũng có thể thay đổi vì reference definition xuất hiện về sau. Những block này phải được **so sánh HTML với lần parse mới nhất**, chỉ sửa khi khác.

`MarkdownBlockDiff.lean` chứng minh, đối với **bất kỳ** oracle/parser và mọi ID block:

- `no_mutation_for_identical_html`: HTML không đổi ⇒ không phát mutation, giữ nguyên DOM;
- `mutation_for_changed_html`: HTML đổi ⇒ cập nhật đúng HTML mới (hoặc xóa);
- `applying_diff_restores_latest`: sau cập nhật, trạng thái khớp chính xác bản parse mới;
- `repeated_reconciliation_correct`: qua tùy ý số lần stream, trạng thái sau lần cuối luôn khớp bản parse cuối.

Lean chứng minh toán học của bước reconcile qua các snapshot tùy ý; bộ test xác nhận adapter Markdown-it đang tạo snapshot và mutation thực tế đúng trên các ví dụ, **không khẳng định đã formal-verify toàn bộ trình phân tích Markdown-it**. Trong UI, việc gom cập nhật theo animation frame và lưu DOM node thuộc trách nhiệm của caller.

`markdownRenderBlocks` parse đúng **một lần** mỗi lần gọi và render từng nhóm token. Khi nguồn chứa `CR` độc lập, nó fallback về một block HTML để tránh trả sai offset. `createMarkdownBlockPipeline().push(token)` parse lại nguồn tích lũy, trả `{ mutations, order }`; `mutations` là `insert/update/remove`, `order` là danh sách ID theo thứ tự hiện tại. Caller cập nhật chính xác các block này, không đụng các block khác.

## Cách chạy lại

Từ `plugins/ui`:

```powershell
lean proofs/MarkdownFence.lean
lean proofs/MarkdownBlockDiff.lean
bun test test/markdown-fence.test.tsx
bun test test/markdown-block.test.tsx
bun run typecheck
```

Định dạng API:

```ts
import { stableMarkdownFences } from "@hh/ui"

const fences = stableMarkdownFences(accumulatedMarkdown)
// [{ start, end, startLine, endLine, markup, content, html }, ...]

import { createMarkdownBlockPipeline } from "@hh/ui"
const pipeline = createMarkdownBlockPipeline()
const { mutations, order } = pipeline.push("- [x] **đã xong**\n")
// Chỉ áp dụng các mutation khác biệt, sắp xếp lại theo order khi cần
```

**Đã có API và chứng minh; chưa đổi cách Render Buffer/DOM của UI.** Code fence đã chứng nhận có thể được giữ lâu dài; block khác chỉ được giữ nguyên DOM trong những lượt mà HTML không thay đổi sau khi parse lại.
