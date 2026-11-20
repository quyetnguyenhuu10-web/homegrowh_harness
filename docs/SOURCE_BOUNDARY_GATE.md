# Strict source-only architecture gate — C++ / TypeScript

## Chạy gate

```powershell
cd D:\homegrowh_harness
npm run verify:source
# Hoặc gọi trực tiếp để truyền options:
npm run check:source
npm run check:source:cpp
npm run check:source:ts
npm run check:source -- --max-diagnostics 0
npm run check:source -- --format json
npm run check:source -- --format sarif
```

Cần Node 24+ và `@babel/parser` trong root devDependencies đã được khai báo.
Không cần compiler, Bun, CMake build tree, application node_modules hay SDK dist.
Nếu chưa có parser, `npm ci --ignore-scripts --no-audit` tại root chỉ cài toolchain
của checker; gate không tự chạy install/build/retry.

`verify:source` là profile riêng, **không** gọi `quick`, `semantic`, tests,
packed-consumer tests hoặc artifact validation. Các profile cũ vẫn giữ nguyên.
CI có job `Strict source only` trên Windows/Linux, không baseline/continue-on-error.
Repo chưa được migration hết có thể làm job này đỏ; không che debt bằng allowlist.

## Phạm vi và inventory

Checker đọc toàn bộ source authored, gồm file chưa tracked; không dựa vào git diff,
git ls-files hay gitignore. Phân tích C/C++ implementation/header/module và
TypeScript/TSX/MTS/CTS, cả `.d.ts` authored. Header C++ không có extension trong
`include/` vẫn được kiểm. JavaScript trong `src/` bị báo để không lách kiểm TS bằng
đổi extension; dependency của nó vẫn được parse.

Không đọc nội dung test/spec/bench/fuzz/fixtures/demo/example; không đọc build,
`.build`, `.lake`, dist, node_modules, vendor, third_party, cache hoặc các output
directories. Báo cáo JSON liệt kê các đường dẫn bị loại và lý do, không âm thầm
bỏ file lỗi. Các package.json authored là metadata identity/exports/dependencies,
không phải kiểm nội dung npm package đã cài. CMakeLists chỉ được inventory nhận
biết, không build hoặc dùng compile_commands.json. Parser implementation là tool
đã cài, không phải source candidate được audit.

**Source production import/include vào đường dẫn bị loại vẫn FAIL.** Không được
đưa leaf sai vào tests/dist rồi import lại để né gate. Symlink/junction trong cây
source không bị follow và làm gate FAIL. Collision khác chữ hoa/thường, path escape,
NUL, lỗi đọc/parse, missing/ambiguous source và dynamic dependency đều không PASS.

## Quy tắc file/role

Trong strict profile, các file implementation không mang role riêng được xem là
leaf; áp dụng cả source cũ, không chỉ file mới. Đây là audit đầy đủ, không phải yêu
cầu tự động rename/refactor toàn repo.

| Role | Được phụ thuộc nội bộ | Bị cấm |
| --- | --- | --- |
| `<name>.public.*` | leaf, Shared Leaf hợp lệ, declaration contract, nhóm support của chính Public, `.public.h` của chính nó | Public khác; support thuộc Public khác; runtime barrel |
| `<public>.<group>.support_public.*` | header của chính nhóm C++, leaf, Shared Leaf hợp lệ, declaration-only contract | Public implementation kể cả import type; support khác; barrel |
| leaf | header C++ cùng unit; Shared Leaf; declaration-only contract (TS phải `import type`) | leaf khác, Public, support, barrel |
| `<name>.shared_leaf.*` | header cùng unit; declaration-only public/types contract | leaf/Public/support/Shared Leaf khác |
| public include contract / internal `.public.h` | declaration contracts | private/runtime implementation |
| TS `index` facade | explicit re-export Public/contracts | leaf/support/Shared Leaf; runtime orchestration; implicit import-then-export wrapper |
| application C++ `main` entry | public contracts/entries | private leaf/support implementation |

Standard library, OS SDK và third-party được khai báo vẫn hợp lệ; chúng không
phải repository leaf khác. Independent library không được phụ thuộc owner/lib/SDK
khác trong repo, kể cả types và package dependency alias. Application compose
public packages tại Public entry. Source support/leaf không có đặc quyền import
runtime Public khác chỉ vì đi qua tên package của owner khác.

C++ leaf/support/shared implementation phải có đúng một private header cùng stem
và include trực tiếp header đó. Leaf/support header cũng cần đúng một implementation
cùng stem; header-only primitive dùng chung phải khai báo Shared Leaf và lý do đúng luật. Không include `.cpp/.cc/.cxx/.ixx` implementation.
Public header không expose private source. Support phải tìm được đúng một Public
owner theo **tên file**: `run.public` sở hữu `run.validate.support_public`, không
suy ra từ tên hàm. Các suffix phải chính xác lowercase, có responsibility stem.
`run.support_public` không hợp lệ.

TypeScript contract được xác định bằng AST declaration-only, không tin tên
`types.ts` suông. Types/contract module chứa runtime code/value import bị báo.
`import type` từ file Public runtime không được miễn luật; tách type contract đúng
owner thay vì dùng type-only để che dependency implementation.

## Shared Leaf là ngoại lệ cuối

Mỗi unit Shared Leaf phải có hai marker trong source (C++ ghi một lần ở header
hoặc implementation; không cần nhân bản comment):

```cpp
// @shared-leaf-reason: Primitive này cần ... vì ownership/contract ...
// @shared-leaf-alternatives: Đã xét gộp/chia boundary, Public điều phối và helper private; không phù hợp vì ...
```

Mỗi nội dung cần tối thiểu 20 ký tự, không được để trống. Đây chỉ là bắt buộc lưu
lý do review theo Engineering Rules, **không phải** bằng chứng máy rằng thiết kế
đã đúng. Marker không miễn bất kỳ dependency rule nào. Reviewer vẫn phải kiểm tra
lý do là thật, không đổi nhãn leaf thành shared để hợp thức hoá coupling.

## Parser và graph

- TS dùng Babel AST, parse fail-fast: imports, side-effect imports, export-from,
  export-star, `import type`, `import()` literal/template tĩnh, import-equals,
  require/member require và worker/module URL. Comment/string thường không trở
  thành import edge. Computed imports, opaque createRequire/loaders/eval, loader
  aliases/escapes bị báo, không chạy chúng để đoán kết quả.
- C++ lexer bỏ line/block comments, string/character/raw literals, xử lý escaped
  newline trước directive (giữ mapping về line source và Unicode UTF-16 offsets).
  Tất cả nhánh preprocessor đều được nhìn thấy. Include literal quote/angle được
  resolve về authored headers; C++ header-unit imports cũng tạo edge, named module/
  partition chưa chứng minh được source identity sẽ FAIL (không đọc BMI/artifact).
  Macro include, include_next/#import/#embed không
  được im lặng coi như không có dependency. Unknown external headers FAIL thay vì
  đoán là SDK; standard/platform/third-party header identities không miễn source
  repo đã resolve được.
- C++ có index namespace/free-function definition/declaration, reference/call và
  function-value/address. Phát hiện được một số forward-declaration/function
  pointer bypass dù không include leaf header. Project API call đã có declaration
  qua public umbrella không bị nhầm là importer include private `.cpp`.
- Graph kiểm direct edges, indirection qua header/type contract/barrel/re-export,
  dependency cycle, cross-owner private source và nested package owners. Cặp `.h`
  / `.cpp` hợp lệ được gộp một unit, không báo cycle giả chỉ vì own header.
- Public package export được kiểm ngay cả chưa có consumer: cần source identity
  duy nhất và role Public/contract/facade. Wildcard private-tree exports bị cấm.
  `dist/x.js` trong manifest chỉ được đối chiếu về source candidate; không đọc dist.
  Alias đường `file:`/`link:`/`npm:` không được che first-party dependencies.

## Giới hạn bắt buộc hiểu đúng

Đây là gate static source, **không phải** chứng minh tuyệt đối mọi luật kiến trúc.
C++ symbol index là lexical/conservative, không phải Clang semantic AST. Ambiguous
binding bị báo cần review, không chọn candidate thuận lợi. Templates, ADL, macros,
class/member-pointer dispatch, runtime callback target và link-time binding không
được chứng minh hoàn chỉnh. Một số pattern phức tạp có thể cần chỉnh parser hoặc
làm dependency explicit sau khi kiểm tra bằng compiler, không thêm exception để
che code sai. Không gán mọi diagnostic conservative thành một runtime bug đã chứng minh.

TS có AST syntax nhưng không chạy typechecker/module loader hoặc execute constant
expressions để suy đoán dependency. Paths/baseUrl/import-map không resolve được
sẽ FAIL (không fallback node_modules/build artifact). Gate không chứng minh resource
ownership, native completion, nguyên nhân lỗi, hay sự đúng đắn của Shared Leaf
justification chỉ nhờ tên file/comment.

Không kiểm test hoặc artifact cũng có nghĩa gate này không thay thế build,
compiler-based static analysis và semantic/runtime suites. Các bước đó thuộc
workflow riêng, không tự động chạy trong `verify:source`.

## Snapshot audit khi triển khai gate

Lần chạy source cuối đã inventory **1.470 file**: 763 C/C++, 668 TypeScript và
39 JavaScript authored trong `src/` được báo để chống né TS; 54 owner, 5.007 edge.
Gate trả **exit 1**, với **3.873 diagnostic**. Con số gồm dependency violations,
thiếu source/pair/justification và binding cần review, không phải 3.873 runtime bug
đã được chứng minh; một nguyên nhân có thể có nhiều witness. Không thêm baseline
hay sửa source application để giấu số này. Root source-only CI vì thế chưa PASS.

Checker self-check có 49 tình huống positive/negative giả lập trong RAM và lint
của 5 file checker có 0 warning/error. Không chạy application tests/build/artifact
suites. Đây không phải kết quả verification semantic của ứng dụng.

## Các đợt sửa source

[Source boundary remediation](SOURCE_BOUNDARY_REMEDIATION.md) ghi nhận các nhóm đã
sửa và kết quả trước/sau, tách khỏi snapshot triển khai gate. Batch declaration
contracts đầu tiên giảm 18 finding (3.873 → 3.855), không thay checker hoặc baseline.

## Kết quả và exit codes

- `0`: không có violation trong phạm vi đã phân tích; không đồng nghĩa chương trình
  compile/chạy đúng hoặc mọi rule semantic đã được chứng minh.
- `1`: có source/metadata/analysis-closure violation, kể cả unresolved/ambiguous.
- `2`: checker không thể hoàn tất (fatal/tooling/argument error); không báo PASS.

Text mặc định in tối đa 80 diagnostic và **luôn** tổng số đầy đủ. `--max-diagnostics
0` in hết; JSON/SARIF chứa toàn bộ finding, path/line/rule và evidence/witness path.
JSON có inventory/exclusions và limitations. Report là đầu ra của audit, không phải
artifact đang được kiểm. Không có baseline, per-file allowlist, disable pragma,
`--force`, auto-fix, auto-rename, retry install hoặc ghi sửa source.

`node scripts/architecture/source_boundary_selfcheck.mjs` là tùy chọn bảo trì
checker: chỉ dùng input giả lập trong RAM, không mở test/fixture/artifact repo;
không nằm trong `verify:source`. Không chạy suite application hay tạo compiler
artifact. Giữ các positive/negative invariant probes khi cải thiện parser.
