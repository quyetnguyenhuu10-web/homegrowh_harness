# Homegrowh Harness — Engineering Rules

Tài liệu dành cho **người viết và review code**. Đây là cách chúng ta tổ chức code để một hệ thống lớn vẫn có thể hiểu, debug, sửa và nâng cấp theo từng phần.

**Triết lý:** Có thể chấp nhận implementation ban đầu chưa đẹp hoặc chưa tối ưu; không chấp nhận ranh giới mơ hồ khiến lỗi không lần ra được và một thay đổi nhỏ phải sửa cả hệ thống. Sửa code được, nhưng mất khả năng cải thiện code thì rất khó tiến xa.

Tài liệu này hướng dẫn *cách hiện thực*. [`../CONTRACT.md`](../CONTRACT.md) là contract kiến trúc bắt buộc; [`ERROR_SCHEMA.md`](ERROR_SCHEMA.md) định nghĩa lỗi; [`VERIFICATION.md`](VERIFICATION.md) mô tả các kiểm tra. Khi tài liệu hướng dẫn khác contract hiện hành, **không tự ý thay semantic của contract**: phải làm rõ và cập nhật contract cùng các boundary liên quan trước.

Đối với các leaf không dùng tiền tố của tên file <...>.public
## 1. Thiết kế theo ranh giới, không theo vẻ đẹp cục bộ

- Mỗi thành phần cần có **trách nhiệm, public contract, owner, đầu vào, đầu ra và lifecycle rõ ràng**.
- Hạn chế tối đa việc thành phần này biết implementation, cấu trúc dữ liệu nội bộ hoặc trạng thái bí mật của thành phần khác.
- Ưu tiên code đơn giản, có thể thay thế và kiểm tra từng phần hơn abstraction phức tạp làm mờ đường chạy.
- Một bug tại thành phần A phải có thể được khoanh vùng chủ yếu trong A hoặc tại boundary của A, không buộc người sửa phải hiểu toàn bộ repo.
- **Libraries never depend. Everything else composes.** Không tạo dependency từ một lib sang lib khác; tầng sở hữu workflow compose các public API.
- Phân biệt **logic** và **policy**: lib generic cung cấp capability; nơi gọi quyết định khi nào, bao nhiêu lần, thử lại hay phục hồi.

Quy tắc này **không** khuyến khích viết code tệ cố ý. Chúng ta chấp nhận đánh đổi sự tinh chỉnh ban đầu để giữ khả năng cải thiện; vẫn phải đúng contract, an toàn và có test phù hợp.

## 2. Public API điều phối; thao tác chi tiết là lá

Đây là quy tắc tổ chức đường gọi mặc định, đồng thời là **ràng buộc dependency bắt buộc** đối với các lib C++ mới và các phần đang được refactor theo mô hình này.

**Public API (orchestrator)** chịu trách nhiệm diễn đạt *một operation công khai* theo trình tự dễ đọc: kiểm tra input, gọi các thao tác chi tiết, kiểm tra kết quả, quyết định bước tiếp theo, trả kết quả/lỗi. Đọc Public API phải thấy được đường đi quan trọng của operation mà không cần lần sâu qua nhiều tầng điều phối.

**Leaf operation (thao tác lá)** thực hiện *một việc cụ thể*: đọc thông tin OS, kiểm tra một điều kiện, tạo resource, chuyển đổi dữ liệu, ghi một phần state... Nó nhận input rõ ràng và trả kết quả/lỗi gốc; **không include, không gọi và không phụ thuộc vào bất kỳ leaf nào khác trong cùng lib**. Không chỉ cấm gọi nhau ở runtime: **cấm cả dependency ở compile time**. Ngoại lệ giới hạn cho primitive dùng chung được đánh dấu `*.shared_leaf.*` **không phải leaf** và chỉ được dùng như phương án cuối.

Không mong muốn:

```text
public_api
  └─ step_A
       └─ step_B
            └─ step_C
                 └─ native_api
```

Mong muốn:

```text
public_api
  ├─ step_A → kết quả/lỗi
  ├─ step_B → kết quả/lỗi
  └─ step_C → kết quả/lỗi
       (mỗi leaf tự triển khai bằng code của chính nó và API bên ngoài lib)
```

Ví dụ giả mã (minh họa cấu trúc, không phải API đã tồn tại):

```text
public_operation(request):
    checked = validate_request(request)        # leaf
    if checked.failed: return checked.error

    opened = open_resource(checked.value)      # leaf
    if opened.failed: return wrap_if_needed(opened.error)

    applied = apply_change(opened.value)       # leaf
    if applied.failed: return wrap_if_needed(applied.error)

    return success(applied.value)
```

### Luật include tuyệt đối trong một lib C++

Một leaf là một cặp `leaf_name.h` / `leaf_name.cpp`. **Mọi file lá độc lập hoàn toàn với các cặp file lá khác**, bất kể cùng folder hay khác domain:

1. `leaf_name.cpp` chỉ được include **header của chính nó** (`leaf_name.h`) trong số các leaf headers của lib.
2. `leaf_name.h` **không được include bất kỳ header lá nào khác**; `leaf_name.cpp` cũng không được include header lá khác, kể cả include gián tiếp qua một header nội bộ.
3. Ngoài header của chính cặp leaf, **không có ngoại lệ riêng cho error header nội bộ**. Nếu nhiều leaf cần include chung error helper/schema nội bộ thì header đó **bắt buộc mang danh tính `*.shared_leaf.h`** (ví dụ `error.shared_leaf.h`) và tuân thủ đầy đủ luật Shared Leaf. Không cho phép `error.h` hoặc `error/error.h` trở thành shared header ngầm chỉ vì nó xử lý lỗi.
4. **Tầng Public implementation** (các file `*.public.cpp` và `*.support_public.cpp`) được include các leaf `.h` cần thiết để điều phối. Public umbrella header chỉ khai báo public contract, **không expose leaf headers**.
5. Hệ thống thư viện chuẩn C++, API/header của OS và third-party dependency được contract cho phép vẫn dùng bình thường. Quy tắc cấm ở đây nói về **include giữa các file implementation nội bộ trong cùng lib**, không phải cấm `<vector>`, `<string>`, `<windows.h>`, v.v.
6. Không dùng forward declaration, include qua file trung gian, global singleton, function pointer hay callback như cách **lách dependency leaf → leaf**. Leaf không biết leaf khác tồn tại.

```text
lib/example/
  include/example                # public umbrella header
  src/
    error.shared_leaf.h          # error nội bộ dùng chung: bắt buộc có hậu tố shared_leaf
    run.public.cpp               # public API implementation; include leaf headers
    read.h                       # kiểu/contract riêng của read
    read.cpp                     # include "read.h" + standard/OS headers
    write.h                      # kiểu/contract riêng của write
    write.cpp                    # include "write.h" + standard/OS headers
    handle.shared_leaf.h         # tùy chọn cuối cùng: primitive độc lập dùng chung
    handle.shared_leaf.cpp
```

```text
                             run.public.cpp
                             /           \
                       #include         #include
                         read.h          write.h
                           |                |
                       read.cpp          write.cpp
                  (include read.h)  (include write.h)

                  read.*  -X->  write.*
                  write.* -X->  read.*
```

Ma trận include **giữa các file do chính lib sở hữu**:

| File include                      | Được include                                                                        | Cấm include                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `read.cpp`                        | `read.h`; `*.shared_leaf.h` đủ điều kiện (kể cả `error.shared_leaf.h`)              | `write.h`/`write.cpp`, bất kỳ file lá khác; error header nội bộ không mang hậu tố `.shared_leaf.h` |
| `read.h`                          | `*.shared_leaf.h` đủ điều kiện chỉ khi contract của read thực sự cần                | `write.h`, public API và các header nội bộ không được phép                                         |
| `write.cpp`                       | `write.h`; `*.shared_leaf.h` đủ điều kiện (kể cả `error.shared_leaf.h`)             | `read.h`/`read.cpp`, bất kỳ file lá khác; error header nội bộ không mang hậu tố `.shared_leaf.h`   |
| `write.h`                         | `*.shared_leaf.h` đủ điều kiện chỉ khi contract của write thực sự cần               | `read.h`, public API và các header nội bộ không được phép                                          |
| `handle.shared_leaf.cpp`          | `handle.shared_leaf.h`, standard/OS/third-party headers và public types nếu cần     | Mọi leaf, Public, Support Public và mọi `*.shared_leaf.h` khác (kể cả `error.shared_leaf.h`)       |
| `handle.shared_leaf.h`            | Standard/OS/third-party headers và public types nếu cần                             | Mọi leaf, Public, Support Public và mọi `*.shared_leaf.h` khác (kể cả `error.shared_leaf.h`)       |
| `run.public.cpp`                  | Public contract header của lib, leaf `.h` và `run.<nhóm>.support_public.h` nếu cần  | `leaf.cpp` hoặc implementation của lib khác                                                        |
| `run.validate.support_public.cpp` | `run.validate.support_public.h`, leaf `.h` cần thiết, `error.shared_leaf.h` nếu cần | `leaf.cpp` hoặc file Public/support_public của nhóm khác                                           |
| Public umbrella header            | Public contract và các dependency kiểu dữ liệu công khai cần thiết                  | Chi tiết implementation/leaf headers                                                               |

### Nhu cầu shared helper là tín hiệu phải xem lại ranh giới leaf

**Leaf được thiết kế để tự đủ trách nhiệm, không phải bị cấm include rồi buộc phải sao chép helper.** Nếu hai hay nhiều leaf có vẻ cần một helper nội bộ chung, trước hết phải coi đó là dấu hiệu **có thể đã chia sai trách nhiệm hoặc sai điểm điều phối**. Không mặc định tạo shared helper; cũng **không mặc định nhân bản logic vào từng leaf** để né luật dependency. `*.shared_leaf.*` là lối thoát có kiểm soát **sau khi đã xét hết các cách thiết kế ranh giới**, không phải ưu tiên thiết kế.

1. Xác định chính xác phần việc chung và **ai phải sở hữu semantic của nó**. Kiểm tra liệu các leaf có thực sự là các thao tác độc lập, với input/output và trách nhiệm được chia đúng hay chưa.
2. Nếu phần việc chung thực sự là **một thao tác độc lập**, thiết kế nó thành **leaf riêng**. Public API hoặc nhóm `support_public` phù hợp gọi leaf đó và truyền kết quả tường minh cho những leaf tiếp theo; **các leaf không gọi nhau**.
3. Nếu phần việc chung không phải thao tác độc lập, **phân chia lại ranh giới**: gộp những trách nhiệm vốn không thể tách, hoặc chuyển điều kiện, chuyển đổi hay phối hợp thuộc orchestration lên tầng Public tương ứng. Không ép giữ hai leaf được chia sai chỉ để giữ cấu trúc file.
4. Các hàm private **chỉ phục vụ implementation của một leaf** vẫn được đặt trong chính cặp `.h`/`.cpp` của leaf đó. Điều này khác với helper nội bộ được thiết kế để nhiều leaf cùng phụ thuộc. Thư viện chuẩn, OS và third-party API hợp lệ không bị tính là shared helper nội bộ của lib.
5. **Không coi duplication là giải pháp kiến trúc.** Nếu vẫn thấy cần chia sẻ hoặc lặp lại cùng một semantic nghiệp vụ qua nhiều leaf, phải xem lại bước (1)–(3) trước khi cân nhắc lựa chọn cuối `*.shared_leaf.*`; không lách dependency bằng include gián tiếp, callback hay forward declaration.

Ví dụ: `Leaf A` và `Leaf B` đều cần kết quả của thao tác `X`. Đừng để `A/B` gọi chung một helper `X`, cũng đừng chép implementation `X` vào cả hai. Hãy để **Public → Leaf X → (kết quả X) → Leaf A/Leaf B** nếu `X` thật sự là một operation độc lập. Dữ liệu đi qua Public bằng contract tường minh; không có cạnh `Leaf → Leaf`.

#### Ngoại lệ cuối cùng: `<tên>.shared_leaf.h/.cpp`

**Chỉ chấp nhận khi đã xem xét và chứng minh không phù hợp** với ba hướng: (1) chia lại trách nhiệm leaf; (2) tách thao tác độc lập để Public/Support Public điều phối; (3) đặt helper private bên trong đúng một leaf. Trước khi thêm `shared_leaf`, phải nêu rõ trong phần giải thích thay đổi vì sao các hướng trên không đáp ứng được.

- Đặt tên **`<tên>.shared_leaf.h`** và **`<tên>.shared_leaf.cpp`**, ví dụ `handle.shared_leaf.h` / `handle.shared_leaf.cpp`. Suffix xác định một **primitive nội bộ được chia sẻ**, không phải thao tác lá, API công khai hay nhóm điều phối.
- **Error không được miễn luật đặt tên:** nếu ≥2 leaf cùng include một header error nội bộ, phải dùng tên như `error.shared_leaf.h` (và `error.shared_leaf.cpp` nếu có implementation). `error.h`, `error/error.h` hay một header lỗi đặt tên khác **không được dùng làm ngoại lệ** cho nhiều leaf cùng include. Nếu error chỉ là phần private của một leaf, giữ nó trong cặp leaf đó; không cần tạo Shared Leaf.
- **Không đánh đồng public error contract với helper nội bộ.** Giữ nguyên cấu trúc `Error`/`Result` và schema công khai đang có; thay đổi danh tính file error dùng chung **không cho phép tự ý đổi public contract hay cách lan truyền lỗi**.
- Leaf chỉ được include **header** `*.shared_leaf.h` thật sự cần. Không include file `.cpp`. Hai leaf có thể dùng cùng primitive này nhưng **không được biết hoặc gọi nhau**.
- `shared_leaf` **không include/gọi leaf, Public API, Support Public hoặc một `shared_leaf` khác**; không tạo mạng/chùm helper phụ thuộc lẫn nhau.
- `shared_leaf` chỉ làm một việc nền tảng, ổn định, không biết workflow; **không điều phối leaf, không retry/fallback, không sở hữu policy cấp cao**, không trở thành manager ẩn. Nếu phải phối hợp nhiều thao tác, việc đó vẫn thuộc tầng Public.
- Ownership, trạng thái và đường lỗi phải tường minh; khi trả lỗi vẫn tuân thủ schema lỗi hiện hành và bảo toàn nguyên nhân gốc. Không dùng suffix để đổi nhãn một leaf vốn đang có workflow.
- **Có quyền dùng, không có nghĩa nên dùng.** Khi có thể thiết kế leaf đúng ranh giới mà không cần `shared_leaf`, **bắt buộc ưu tiên phương án không có `shared_leaf`**.

```text
Ưu tiên:  Public ──► Leaf X, Leaf A, Leaf B   (không shared helper)

Chỉ khi thật sự cần:
         Public ──► Leaf A ──┐
                └► Leaf B ──┴──► handle.shared_leaf

         Leaf A -X-> Leaf B
         shared_leaf -X-> leaf/public/support_public/shared_leaf khác
```

### Public API lớn được tự chia trách nhiệm, nhưng phải tự trị bên trong Public

Không bắt buộc mọi public operation của cả lib phải dồn vào **một file** hay **một hàm điều phối khổng lồ**. Khi số lượng public API nhiều, các operation rời rạc hoặc trách nhiệm không còn liền mạch, **được phép và nên chia ngay tầng Public** thành các nhóm/file theo capability hoặc operation cụ thể.

Điều kiện bắt buộc của việc chia là **mỗi nhóm Public tự trị**:

1. Mỗi nhóm có trách nhiệm, entrypoint, input/output, error handling và owner/lifecycle của operation **riêng, rõ ràng**. Nhóm tự điều phối trực tiếp những leaf cần thiết để thực hiện đúng public contract của nó.
2. **Chia tại tầng Public, không chia orchestration xuống leaf.** Không biến leaf thành sub-manager chỉ vì Public API có quá nhiều bước.
3. **Không biến các nhóm Public thành chuỗi điều phối lồng nhau**: Public API A không gọi Public API B của cùng lib để giấu các bước thực thi. File `.public.cpp` có thể gọi **nhóm `.support_public.cpp` thuộc cùng trách nhiệm** để chia việc trong tầng Public (một mức, không tạo chuỗi support → support); nhóm support phải tự điều phối phần việc của mình. Nếu cần phối hợp *nhiều* public operation thành một workflow cấp cao, để caller/Session sở hữu việc phối hợp theo contract.
4. Có thể sử dụng **cùng một leaf độc lập** từ nhiều nhóm Public khi phù hợp, nhưng không tạo dependency giữa các leaf. Với tài nguyên/state dùng chung, phải quy định owner và cơ chế phối hợp rõ ràng tại boundary thích hợp; “tự trị” không có nghĩa được tranh chấp hoặc nhân đôi state.
5. Các nhóm Public chỉ **phân chia implementation và trách nhiệm**, không tự tạo public protocol/semantic mới. Public umbrella header và public contract hiện hành vẫn là nguồn khai báo cho caller.
6. Không có ngưỡng số dòng/hàm cứng. Tách khi trách nhiệm đã khác nhau hoặc đường điều phối khó đọc; không tách cơ học để làm file ngắn.

Ví dụ:

```text
lib/example/
  include/example
  src/
    filesystem.public.cpp    # public filesystem operation
    process.public.cpp       # public process operation
    filesystem.inspect.support_public.h
    filesystem.inspect.support_public.cpp # nhóm inspect do filesystem sở hữu
    filesystem.prepare.support_public.h
    filesystem.prepare.support_public.cpp # nhóm prepare do filesystem sở hữu
    leaf/
      inspect.h / inspect.cpp
      create.h  / create.cpp
      spawn.h   / spawn.cpp
    error.shared_leaf.h           # nếu nhiều leaf thật sự cần error nội bộ chung

filesystem.public ──► inspect, create
filesystem.public ──► filesystem.inspect.support_public ──► inspect
filesystem.public ──► filesystem.prepare.support_public ──► create
process.public    ──► inspect, spawn

filesystem.public -X-> process.public       (không Public API → Public API)
filesystem.inspect.support_public -X-> filesystem.prepare.support_public
                                      (không support → support)
inspect           -X-> create / spawn       (không leaf → leaf)
```

**Kết quả mong muốn:** Một lib có thể có nhiều nhóm Public độc lập, **mỗi nhóm là một đầu điều phối tự trị**, còn các leaf vẫn hoàn toàn không biết nhau. Trách nhiệm tăng thì chia theo chiều ngang ngay trong Public, không kéo dài cây phụ thuộc xuống dưới.

#### Quy tắc đặt tên file C++ theo vai trò

**Tên file phải cho biết ngay trách nhiệm của nó trong kiến trúc.** Sử dụng các hậu tố cố định dưới đây, đặt **trước** phần mở rộng:

| Vai trò                      | Tên file                                        | Ý nghĩa                                                                                            |
| ---------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Public API                   | `<tên>.public.cpp`                              | File triển khai một hoặc nhiều API public cùng trách nhiệm (ví dụ `run.public.cpp`)                |
| Nhóm phân chia Public        | `<tên-public>.<tên-nhóm>.support_public.cpp`    | Nhóm trách nhiệm thuộc một Public API xác định (ví dụ `run.validate.support_public.cpp`)           |
| Header nội bộ khi cần        | `<tên-public>.<tên-nhóm>.support_public.h`      | Header cùng tên của nhóm support, **không** đưa vào public umbrella header                         |
| Leaf                         | `<tên>.h` / `<tên>.cpp`                         | Một cặp file lá độc lập, không include/call leaf khác                                              |
| Shared Leaf (phương án cuối) | `<tên>.shared_leaf.h` / `<tên>.shared_leaf.cpp` | Primitive nội bộ dùng chung cho leaf, không điều phối và không phụ thuộc vào leaf/shared_leaf khác |

- **Tên file không nhất thiết phải là tên hàm/API public.** Tên file phải mô tả trách nhiệm hoặc nhóm chức năng; một file `.public.cpp` được phép chứa nhiều hàm API public có cùng trách nhiệm, không ép mỗi hàm API vào một file riêng.
- `<tên-public>` **bắt buộc trùng phần tên đứng trước `.public.cpp`** của file chứa Public API sở hữu nhóm, **không phải tên hàm API**. `<tên-nhóm>` **bắt buộc là tên riêng mô tả trách nhiệm của chính file support**, không được bỏ trống. Ví dụ `run.public.cpp` sở hữu `run.validate.support_public.cpp` và `run.prepare.support_public.cpp`.
- Tên file thể hiện ngay ownership: `run.validate.support_public.cpp` thuộc `run.public.cpp`, **không phải** thuộc `prepare.public.cpp` hay một nhóm Public tùy ý. Một Public API có thể có nhiều nhóm support tự trị với những `<tên-nhóm>` khác nhau.
- Không dùng dạng cũ `run.support_public.cpp` vì không xác định được trách nhiệm riêng của nhóm support.
- Nếu cần header cho `<tên>.public.cpp`, tên tương ứng là `<tên>.public.h`; header này **không thay thế** contract public chính thức trong `include/<lib>/`.
- `support_public` **vẫn thuộc tầng Public, không phải leaf và không phải public API mới**. Nó tự điều phối leaf cho phần việc được giao; chỉ `<tên-public>.public.cpp` sở hữu nó được gọi nhóm support tương ứng. Support không gọi support khác hoặc một public operation khác.
- Không đặt tên leaf là `.public` hay `.support_public` để lách ràng buộc leaf isolation. Không đặt tên file orchestration chung chung như `run.cpp` khi đó là Public API hoặc nhóm Public support.
- Không đổi tên một leaf thành `*.shared_leaf.*` để hợp thức hóa dependency. Phải đáp ứng đầy đủ điều kiện ngoại lệ cuối cùng ở trên.
- Khi **nhiều leaf cùng include error nội bộ**, file error cũng phải có danh tính `*.shared_leaf.h`; vị trí trong folder `error/` hay tên `error.h` đơn thuần không tạo quyền dùng chung.
- Áp dụng khi tạo mới hoặc refactor file liên quan; **không đổi tên hàng loạt file cũ** nếu nhiệm vụ chưa yêu cầu migration.

### Giới hạn quan trọng

- Đây **không phải** luật cấm gọi mọi hàm lồng nhau. Leaf vẫn được gọi hàm private trong **chính cặp `.h`/`.cpp` của nó**, API hệ điều hành, thư viện chuẩn hoặc third-party được cho phép; RAII và helper nằm trong cùng leaf là hợp lệ. **Không được** include/call helper của một leaf khác, kể cả helper thuần hoặc wrapper OS. Riêng `*.shared_leaf.*` chỉ được dùng theo quy trình ngoại lệ cuối cùng.
- Public API của lib chỉ điều phối các bước **thuộc một operation đã được yêu cầu**, không được tự phát minh workflow, fallback, retry, repair, reconnect, scheduling hoặc policy cấp Session.
- **Session** mới là nơi compose các public API từ nhiều lib thành session flow. Public API của lib không được gọi trực tiếp public API của lib khác. Host/plugin/UI không được tự ghép một session flow song song.
- Không tạo thêm một chuỗi `manager → service → handler → helper` chỉ để chuyển tiếp lời gọi; nếu tầng trung gian không có trách nhiệm hoặc contract riêng, cân nhắc bỏ nó.
- Khi một operation thực sự phức tạp, tách leaf theo trách nhiệm và giữ orchestration nhìn thấy được tại entrypoint, thay vì giấu orchestration vào một leaf lớn.

### Gate source-only nghiêm ngặt cho C++ và TypeScript

Theo profile strict của repo, cùng ranh giới vai trò được áp dụng cho `.ts`,
`.tsx`, `.mts`, `.cts` như C++: `<name>.public.*`,
`<public>.<group>.support_public.*`, `<name>.shared_leaf.*`; implementation
không có suffix vai trò được audit như leaf. TS declaration-only contract được
xác nhận bằng AST; `types.ts` không tự có quyền chứa runtime implementation.
`index` chỉ là explicit public export facade, không phải nơi giấu orchestration.
`import type` từ implementation Public/support khác vẫn là dependency và không
được dùng để lách luật.

**Support Public chỉ điều phối leaf** trong phần việc của mình. Các dependency
phục vụ contract vẫn hợp lệ: header C++ cùng nhóm, Shared Leaf đúng điều kiện
cuối cùng, declaration-only contracts và thư viện chuẩn/OS/third-party hợp lệ.
Support không import/include Public implementation, support khác hoặc barrel
che các implementation đó, kể cả qua package alias. Chỉ Public owner xác định
bằng tên file được gọi support của mình. Independent library không phụ thuộc
capability/library khác trong repo; application compose tại Public entry.

`npm run verify:source` / `npm run check:source` kiểm toàn bộ authored production
source, kể cả file chưa tracked; không scan test, fixture, vendor, dependency,
build output hay artifact và không chạy compiler/runtime tests. Import từ source
production vào các vùng bị loại vẫn thất bại. Strict audit áp dụng cả file cũ,
không dùng baseline hoặc grandfather whitelist để che vi phạm; không tự rename
hoặc refactor diện rộng chỉ để PASS. Các profile verify cũ là workflow riêng.

Mỗi unit Shared Leaf phải lưu cả `@shared-leaf-reason:` và
`@shared-leaf-alternatives:` trong source để reviewer đối chiếu điều kiện ngoại lệ
cuối cùng; comment không miễn dependency rule và không chứng minh lý do là đúng.
Giới hạn static analysis (đặc biệt binding C++ template/macros/ADL/callback) phải
được báo rõ, không đồng nhất audit PASS với chứng minh semantic hoàn chỉnh.

Chi tiết ma trận, parser, phạm vi, giới hạn và lệnh JSON/SARIF:
[SOURCE_BOUNDARY_GATE.md](SOURCE_BOUNDARY_GATE.md).

## 3. Lỗi phải giữ nguyên nhân từ điểm phát sinh

Toàn repo dùng **một** schema có 6 field: `source`, `operation`, `type`, `message`, `data[]`, `causes[]`. C++ `Error` và TypeScript `HHError` phải có cùng semantic qua process, IPC, plugin và UI.

1. **Leaf ghi nhận lỗi thực tế ngay nơi phát sinh.** Khi OS/API trả lỗi, giữ native code/category, tên API, path và facts hữu ích trong `data[]`. Không đoán lỗi từ triệu chứng nếu đã có lỗi gốc.
2. **Public API không nuốt hoặc làm nghèo lỗi.** Nếu không bổ sung semantic mới, forward nguyên lỗi. Nếu cần thêm bối cảnh operation, wrap với lỗi cấp dưới nằm **nguyên vẹn** trong `causes[]`.
3. **Không biến lỗi thành success.** Không fallback/retry/auto-repair ngầm để operation trông như thành công; mọi policy hồi phục phải explicit tại owner thích hợp.
4. **Cleanup cũng cần bảo toàn lỗi.** Dùng RAII cho tài nguyên quan trọng (HANDLE, file, lock, process handle...). Nếu có nhiều lỗi độc lập, lưu chúng đúng cấu trúc `causes[]`, không nối thành một chuỗi thông báo.
5. `Result<T>` giữ invariant: hoặc value hợp lệ, hoặc error hợp lệ; không trả hai kết quả có nghĩa cùng lúc.

```text
Leaf: CreateFileW(path) → Error {
  source: account_sandbox,
  operation: CreateFileW,
  type: system_error,
  message: "CreateFileW failed",
  data: [{ api: CreateFileW, code: 5, path: ... }],
  causes: []
}

Public API: Error {
  source: account_sandbox,
  operation: run_native,
  type: dependency_error,
  message: "Native resource operation failed",
  data: [ ...bối cảnh operation... ],
  causes: [ toàn bộ lỗi CreateFileW phía trên ]
}
```

Tên operation và type ở ví dụ là minh họa; implementation thực phải dùng semantic đang được contract định nghĩa. Đừng wrap chỉ để tăng số tầng hay đổi câu chữ.

## 4. Tránh giao tiếp “vô danh”

“Lập trình vô danh” ở đây chỉ **giao tiếp vượt ranh giới độc lập mà thiếu danh tính, điểm đến, owner, vòng đời hoặc trạng thái bàn giao xác định**; không đồng nghĩa với mọi callback, buffer hay lời gọi trực tiếp.

Khi event, message, callback hoặc resource đi qua boundary độc lập, phải trả lời được:

| Câu hỏi                          | Thông tin cần rõ                                                     |
| -------------------------------- | -------------------------------------------------------------------- |
| Ai phát và gửi cho ai?           | Source, destination/address hoặc một reference/handle có ý nghĩa     |
| Message nào, thuộc lượt nào?     | Message/request/session ID hoặc correlation tương ứng                |
| Ai sở hữu dữ liệu và resource?   | Owner của buffer, handle, queue và quyền sử dụng                     |
| Bàn giao thành công nghĩa là gì? | Accepted, delivered, processed — phân biệt đúng mức contract yêu cầu |
| Khi lỗi, đóng hoặc hủy thì sao?  | Error path, timeout/cancel/cleanup và quy tắc giải phóng             |
| Ai đảm bảo thứ tự và đánh thức?  | Delivery ordering và signaling tại đúng boundary                     |

- Buffer, callback, direct call hoàn toàn hợp lệ **bên trong một phạm vi sở hữu rõ ràng** hoặc khi public contract đã thể hiện rõ quan hệ caller/callee.
- Với các module/process độc lập đã chọn contract IPC, giao tiếp phải đi qua giao thức đó; không đi tắt bằng shared buffer hay callback ẩn.
- Không tự thêm ACK, retry, timeout, persistence hay đảm bảo giao hàng mạnh hơn contract. Ví dụ, IPC nhận message **không đồng nghĩa** với nghiệp vụ đã xử lý xong.
- Tránh fire-and-forget khiến không ai biết message còn sống, bị từ chối, đã tiêu thụ hay thất lạc.

Đối chiếu các quyết định IPC cụ thể với [`MESSAGE_HUB.md`](MESSAGE_HUB.md) và public contract của module liên quan.

## 5. Phân chia trách nhiệm trong repo

| Khu vực             | Trách nhiệm                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/`              | Capability generic; public API nhỏ, deterministic, fail-fast, không biết Session/Host và không hardcode policy nghiệp vụ              |
| `package/sessions*` | Sở hữu orchestration của session, tool loop, thứ tự thực thi và việc compose public lib API theo đúng contract                        |
| `plugins/`          | Adapter/entry theo manifest và plugin protocol; không tạo protocol riêng cho generic host                                             |
| `host/`             | Điều phối ở boundary host theo API được phép; không xuyên qua Session để compose lại lib workflow                                     |
| UI/TUI              | Trình bày, nhận tương tác và giữ state hiển thị ngắn hạn; domain state thuộc owner của nó, không được có bản sự thật thứ hai trong UI |

Trong lib C++:

```text
lib/<name>/
  include/<name>/       # public umbrella header nhỏ
  src/                  # implementation chung, nhóm theo domain
    windows/            # code chỉ dành cho Windows nếu cần
    linux/              # code chỉ dành cho Linux nếu cần
  test/ (hoặc tests/)   # test gần owner
  CMakeLists.txt
```

- Public header chỉ lộ contract cần dùng; header detail nằm cạnh implementation.
- Chỉ các file tầng Public (`*.public.cpp`, `*.support_public.cpp`) include các leaf headers. Mỗi leaf `.cpp` include `.h` của chính nó; nếu phải dùng chung error/helper nội bộ thì **chỉ qua header `*.shared_leaf.h` đúng luật**, kể cả `error.shared_leaf.h`. Không có cạnh include/call nào giữa các leaf.
- Không include `src/` của lib từ Session hoặc module khác. Không bypass facade để gọi platform backend.
- Không nhét đường dẫn, tên executable, policy, endpoint hay giả định môi trường vào lib generic: truyền qua config/input theo contract.
- Dùng kiểu dữ liệu biểu đạt semantic/ownership; tránh copy ngầm và sử dụng `std::move` đúng chỗ khi chuyển quyền sở hữu.
- Tài nguyên được tạo ở đâu thì phải có owner và quy tắc cleanup rõ ở đó.

## 6. Cách triển khai và refactor

1. **Xác định boundary trước:** người gọi, owner, public operation, trạng thái được sở hữu, input/output/error contract.
2. **Vẽ luồng một tầng:** liệt kê leaf mà Public API trực tiếp cần gọi, kèm thứ tự và nhánh lỗi.
3. **Cài từng leaf:** mỗi leaf làm một nhiệm vụ, include `.h` của chính nó; kiểm tra không có include/call trực tiếp hoặc gián tiếp giữa các leaf. Chỉ thêm `*.shared_leaf.h` khi đã có lý do rõ ràng loại trừ các cách thiết kế không cần chia sẻ. **Ngay cả error dùng chung cũng phải đặt tên `error.shared_leaf.h`, không có ngoại lệ `error.h`.**
4. **Nối tại Public API:** entrypoint nhìn được đường chạy, không để policy ẩn trong helper. Dùng `<tên>.public.cpp` cho entrypoint; nếu quá đông hoặc rời rạc thì chia thành `<tên-public>.<tên-nhóm>.support_public.cpp` **tự trị** và có tên trách nhiệm rõ ràng, không tạo Public API → Public API hoặc support → support.
5. **Đảm bảo lỗi nhân quả:** xác định vị trí lấy native error, nơi forward và nơi wrap `causes[]`.
6. **Kiểm tra event/resource:** identity, owner, address/correlation, handoff, cancel và cleanup.
7. **Viết test tại owner:** thành công, lỗi OS/dependency, lỗi qua boundary, cleanup và negative cases.
8. **Refactor cục bộ:** chỉ thay phạm vi được giao; không thay semantic public khi nhiệm vụ là cải thiện cấu trúc bên trong.

Khi buộc phải đổi public contract, làm theo trình tự trong `CONTRACT.md`: xác định semantic mới → cập nhật các representation và version/schema liên quan → cập nhật contract test → cập nhật implementation.

### Dấu hiệu cần xem lại thiết kế

- Muốn biết một Public API làm gì phải mở liên tiếp nhiều hàm điều phối.
- Một leaf lại quyết định gọi leaf khác, tự retry hoặc tự phục hồi.
- Một leaf `.h`/`.cpp` include file lá khác, dùng forward declaration để gọi chéo hoặc phụ thuộc header nội bộ không được phép (chỉ có `*.shared_leaf.h` đủ điều kiện là ngoại lệ dùng chung).
- Hai leaf include chung `error.h`, `error/error.h` hoặc bất kỳ error header nội bộ nào **không mang hậu tố `.shared_leaf.h`**.
- `*.shared_leaf.*` được tạo quá sớm, chứa điều phối, hoặc phụ thuộc vào leaf, Public, Support Public hay shared_leaf khác.
- Hai leaf cần chung một helper nội bộ hoặc đang sao chép cùng logic nghiệp vụ: coi là tín hiệu phải xét lại cách chia leaf/điểm điều phối, không hợp thức hóa bằng cách nhân bản code.
- Public API quá nhiều trách nhiệm nhưng không tách được theo domain; hoặc đã chia file Public nhưng các file đó lại gọi nhau như một chuỗi manager.
- Tầng trên nhận lỗi kiểu “failed” nhưng mất native code, path hoặc root cause.
- Event rơi vào queue/buffer nhưng không xác định được owner, địa chỉ, message ID hoặc trạng thái bàn giao.
- Sửa một chức năng khiến nhiều lib độc lập phải thay đổi implementation nội bộ.
- UI và domain cùng giữ hai bản state có thể mâu thuẫn.
- Test chỉ kiểm tra success, không chứng minh ranh giới và propagation khi lỗi.

## 7. Quy tắc hoàn thành

Code được xem là sẵn sàng review khi người đọc có thể trả lời: **Ai điều phối? Ai thực hiện? Ai sở hữu? Lỗi gốc nằm đâu? Có thể nâng cấp phần này mà không phá phần khác không?**

Với thay đổi code, chạy `npm run verify:quick` tại root; khi sửa TS/Session/Host/plugin, chạy thêm `npm run verify:semantic` và owner tests theo phạm vi. Xem [`VERIFICATION.md`](VERIFICATION.md). Không chỉnh hoặc tắt checker chỉ để tạo PASS; báo rõ mọi lỗi chưa giải quyết.
