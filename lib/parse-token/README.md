# Parse Token — JSON delta DSL

Đây là một **parser thuần**, không quản lý request, Session, SSE connection,
provider credential hay UI. Một đầu vào là **một JSON event đã decode từ SSE**,
một đầu ra là danh sách fragment văn bản có định danh kênh và scope.
Fragment **không phải BPE token/token ID**; ranh giới SSE và ranh giới token
của model không nhất thiết trùng nhau.

## API

`@hh/parse-token` cung cấp `createTokenDeltaParser(document)`.
Nạp `token.json` **một lần** rồi gọi (sau `npm run build`):

```ts
import { createTokenDeltaParser } from "@hh/parse-token"
import { readFile } from "node:fs/promises"

const document: unknown = JSON.parse(
  await readFile(new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8")
)
const parser = createTokenDeltaParser(document)
const delta = parser.parse("deepseek", "chat_completions", {
  choices: [{ index: 0, delta: { reasoning_content: "đang nghĩ", content: "chào" } }],
})
// [
//   { channel: "content", text: "chào", scope: "0" },
//   { channel: "reasoning", text: "đang nghĩ", scope: "0" },
// ]
```

Session/Host chọn **chính xác** `vendor + endpoint` từ cấu hình request.
Không đoán vendor từ event và không fallback OpenAI khi vendor lạ. Trường
`scope` là `output_index` ở Responses, `index` ở Anthropic, hoặc vị trí
choice/candidate đầu tiên tại `*`; nếu không có thì `0`. Consumer ghép
fragment theo **(requestId, scope, channel)**. Khi nhận `data: [DONE]`, SSE
framer tự đóng stream; marker này không phải JSON delta nên không chuyển
vào `parse()`.

## DSL `token.json`

Mỗi `profiles[]` có `vendor`, `endpoint`, `selectors[]`. Mỗi selector:

| Thuộc tính | Nghĩa |
| --- | --- |
| `channel` | `content` hoặc `reasoning` |
| `when` | Danh sách điều kiện AND trên **event gốc**: `{path:[...],equals:...}` hoặc `{path:[...],exists:true}` |
| `group` | Path dẫn tới đối tượng chứa fragment; `"*"` duyệt một mảng theo thứ tự |
| `value` | Path tương đối từ group tới chuỗi delta UTF-8 |
| `when_group` | Điều kiện trên group, dùng cho `thought: true` của Gemini |
| `unless` | Bỏ qua group khớp điều kiện, dùng để tránh trộn thinking/content hoặc fallback kép |
| `scope` | Path tùy chọn trên event gốc, ghi đè index tự lấy từ `*` |

Selector nào không khớp sẽ không phát fragment. Giá trị text vắng mặt,
`null`, hoặc chuỗi rỗng không phát fragment. Một giá trị **đã khớp nhưng không
phải string** gây `ParseTokenError` theo HHError 6 trường; schema path sai,
vendor/endpoint trùng hoặc không đăng ký cũng thất bại rõ ràng.

Không chèn mặc định ký tự phân cách, không trim, không nối text của hai scope,
không tự suy đoán `reasoning_content` là `content`. Các selector chạy theo
thứ tự khai báo. Parser không quản lý tích lũy snapshot; consumer tự nối các
fragment đã nhận theo thứ tự event của request.

## Phạm vi vendor

| Vendor | Endpoint DSL | Cơ sở |
| --- | --- | --- |
| OpenAI | `chat_completions`, `responses` | JSON schema trong `lib/model_protocol/src/vendor/openai`; snapshot test của Session V2 |
| DeepSeek | `chat_completions`, `responses` | JSON schema trong `lib/model_protocol/src/vendor/deepseek`; `reasoning_content` |
| nanoGPT | `chat_completions`, `responses` | JSON schema trong `lib/model_protocol/src/vendor/nanoGPT`; OpenAI-compatible shapes |
| Mistral | `chat_completions` | Config từng được mô hình hóa trong Lean `VendorDispatch` |
| Cohere | `chat_v2` | Config từng được mô hình hóa trong Lean `VendorDispatch` |
| Anthropic | `messages` | Event `content_block_delta` trong thí nghiệm Lean `StreamProviders` |
| Gemini | `generate_content` | Cấu trúc `candidates[].content.parts[]`, nhóm `thought`/text |

Các vendor trong thí nghiệm Lean **không đồng nghĩa** đã được tích hợp vào
`model_protocol` production. Bonsai/localhost là **route vận chuyển
OpenAI-compatible**, không phải profile delta thứ hai: caller chọn profile
`openai` theo route trong `lib/model_protocol/src/tools_use/url_routes.json`.
Nếu API vendor thay đổi shape thì cần sửa `token.json` và thêm fixture, không
sửa nhánh vendor trong parser.

## Lean: chứng minh và kiểm tra file thực

`TokenDelta.lean` là **reference interpreter độc lập bằng Lean 4**, đọc
trực tiếp `token.json` trên đĩa. Các định lý được Lean kernel kiểm tra:

- `exact_text`: trích xuất đúng nguyên văn Unicode string từ path;
- `absent_text`, `nontext_rejected`: missing không phát, wrong type báo lỗi;
- `canonical_batch_append`: ghép các batch fragment đã normalize bảo toàn
  thứ tự và nội dung;
- `unrelated_profile`, `matching_profile`, `empty_registry`: route
  theo vendor/endpoint không bị profile không liên quan chiếm;
- chương trình `main` kiểm tra **tất cả 10 profile hiện có** của chính file
  JSON cùng các fixture content, reasoning, scope và negative cases;
- `#print axioms` in ra tiên đề của các định lý để audit, không có
  `sorryAx` hay `Lean.ofReduceBool`.

## NPM độc lập

SDK độc lập nằm tại `lib/parse-token`, không cần Chat Workspace, Session,
Bun, React hay bất kỳ runtime dependency nào. Dùng Node 24+ và npm.
Thực thi ngay trong thư mục SDK:

```powershell
cd D:\homegrowh_harness\lib\parse-token
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
npm pack
# Tùy chọn, cần Lean 4 trên PATH:
npm run verify:lean
# Hoặc chạy cả npm tests và Lean: npm run verify
```

`npm ci` chỉ cài dev toolchain đã khai báo; `npm run build` chỉ build SDK,
không tự cài package hay sửa consumer. Build xuất ESM, declarations và bản sao
nguyên byte của rules vào `dist/`. Public subpath `@hh/parse-token/token.json`
trỏ tới `dist/token.json`, không cần source tree khi cài tarball.
Package chỉ đóng gói `dist/`, manifest và README; không ship source, proof,
tests hay dev dependencies. `private: true` ngăn vô tình publish lên registry.

`npm test` dùng Node test runner: fixtures của cả 10 profile, lỗi sáu trường,
Unicode/scope/channel, boundaries và **tarball thật**. Isolation test pack SDK,
cài riêng tarball local bằng npm **offline**, tắt scripts, trong fixture ngoài
repo rồi chạy public ESM, resource export và type consumer (compiler là dev
toolchain của SDK). Không tải dependency từ registry và không cài vào repo.
Nếu môi trường redirect temp vào repo, test sẽ thất bại chứ không tự skip.
Có thể chọn một thư mục temp ngoài repo mà bạn đã có quyền ghi bằng
`HH_PARSE_TOKEN_TEST_TMP` trước khi chạy test.

Cài SDK ở ứng dụng khác bằng `npm install <đường-dẫn-tarball.tgz>` từ thư mục
consumer; consumer chỉ import public exports như ví dụ trên. Khi dùng với
Chat Workspace trong repo, `npm run chat:install -- --plan` và
`npm run chat:install` build SDK trước khi npm pack các dependency `file:`
của application. Sau đó chạy `npm run chat:build`. Không dùng junction hoặc
copy SDK vào `node_modules` thủ công. Đổi DSL/runtime sau này cần build và
cài lại packed artifact trước khi build application.

`verify:lean` là gate riêng cần Lean 4 trên PATH; `npm test` không khẳng định
proof Lean đã được chạy.

**Giới hạn chứng minh:** các theorem chứng minh interpreter *reference*;
runtime TypeScript được kiểm tra bằng fixture/test, **chưa có refinement proof
từ mã TS sang Lean**. Kiểm tra file JSON chứng minh file hiện tại phù hợp với
fixture đã khai báo, **không chứng minh các vendor ngoài mạng bắt buộc tuân
theo schema đó**. SSE framing, lỗi vận chuyển, ghép request và BPE tokenizer
không nằm trong contract của module này.
