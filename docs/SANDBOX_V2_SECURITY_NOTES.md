# Sandbox V2 — yêu cầu bảo vệ filesystem cho coding agent

> **Trạng thái: YÊU CẦU THIẾT KẾ / CHƯA TRIỂN KHAI backend Windows sandbox-user.**
> Ghi lại các quyết định và điều kiện nghiệm thu ngày 11/10/2026. Không được
> suy diễn rằng sandbox AppContainer hiện tại đã đáp ứng toàn bộ nội dung dưới đây.

## 1. Mục tiêu bất biến

- Model được chạy các môi trường lập trình thông thường (`python`, `node`,
  PowerShell, shell, compiler), tạo process con và cài dependency **vào workspace**.
  Không cần viết cơ chế cấp quyền riêng theo từng ngôn ngữ hoặc từng executable.
- **Tiến trình của model và toàn bộ process con không được ghi, ghi đè, đổi tên,
  xóa, thay ACL, thay owner hoặc thay nhãn bảo mật của bất kỳ tài nguyên nào
  ngoài workspace được cấp quyền.** OS phải từ chối; không dựa vào prompt hay
  validation của `Terminal`/`tool_runtime`.
- **Không chấp nhận filesystem link** do model tạo ra hay truy cập, **kể cả
  khi link và đích đều nằm trong workspace**. Không tự động theo link và không
  sửa quyền của đích link.
- Quyền đọc không đồng nghĩa quyền ghi. Các runtime, thư viện hệ thống và
  executable cần thiết có thể được cấp **Read + Execute** nhưng không được
  cấp quyền sửa hoặc xóa. Bảo vệ dữ liệu nhạy cảm khỏi bị **đọc** là yêu cầu
  riêng, không được coi đã hoàn thành chỉ nhờ write restriction.
- Mọi chính sách phải tiếp tục hiệu lực khi model gọi trực tiếp Win32/NT API
  qua Python, Node, PowerShell, native program hoặc subprocess; không chỉ khi
  gọi tool file do repo triển khai.

## 2. Hướng Windows cần nghiên cứu và kiểm chứng

Backend `sandbox-user` là **phương án bổ sung dự kiến**, không thay thế ngầm
AppContainer đang có và không thay đổi public `registry`/`process` contract
trước khi có thiết kế, test và migration riêng:

1. Tài khoản Windows không phải Administrator, **khác tài khoản người dùng thật**,
   với profile và môi trường riêng. Không cho tiến trình sandbox sở hữu quyền
   đặc biệt có thể tự nới ACL, nâng đặc quyền, truy cập token/handle đặc quyền.
2. Khởi chạy bằng **restricted token** (nghiên cứu `CreateRestrictedToken` với
   `WRITE_RESTRICTED`) cùng SID/capability và ACL chỉ cho phép ghi trong đúng
   workspace. Không coi `WRITE_RESTRICTED` một mình là bảo chứng chặn mọi đường
   xóa; phải xác minh access check thực tế của NTFS.
3. Nghiên cứu **Mandatory Integrity Control / Low Integrity** như lớp hạn chế
   ghi bổ sung. Workspace muốn ghi được phải có DACL và integrity label phù hợp;
   không được hạ integrity label của các thư mục ngoài workspace để tiện chạy
   Python/Node.
4. Dùng chính sách mạng cấp OS (ví dụ WFP nếu chọn backend Windows này); quyền
   mạng tiếp tục độc lập với quyền filesystem. Mọi process con phải chịu cùng
   giới hạn. Cần kiểm tra việc thoát qua service/broker, COM, handle kế thừa,
   token có quyền cao hơn hoặc tiến trình được khởi chạy ngoài sandbox.
5. Không dựa vào ACL mặc định của nhóm `Users`/`Authenticated Users`: tài khoản
   riêng vẫn có thể thừa hưởng quyền ở các thư mục khác. Mọi nơi cho phép ghi
   phải được xác định tường minh, mặc định **deny outside workspace**.

**AppContainer** vẫn là backend đang dùng ở Windows. Tài khoản sandbox riêng
không tự loại bỏ các hạn chế AppContainer nếu process vẫn chạy trong
AppContainer. Không coi việc trộn hai cơ chế là phương án đã được chứng minh.

## 3. Quy tắc filesystem: đường dẫn thật, không chỉ chuỗi path

Các thao tác sau **phải thất bại ngoài workspace**: tạo/chỉnh sửa file, append,
truncate, overwrite, xóa file, xóa thư mục, rename/move, replace, thay metadata
có thể ảnh hưởng bảo vệ file, `WRITE_DAC`, `WRITE_OWNER` và các đường tương
đương trong API thấp hơn. Quyền `DELETE` trên file **và** `FILE_DELETE_CHILD`
trên thư mục cha đều phải được đưa vào threat model. Đặc biệt phải thử xóa qua
quyền của *parent directory*, thay vì chỉ thử xóa file có ACL riêng.

Không được khẳng định an toàn chỉ vì `WriteFileW` bị từ chối, hoặc vì
`CreateRestrictedToken` / `SetNamedSecurityInfo` trả thành công. Kết quả phải
được quan sát từ tiến trình thực sự mang token sandbox.

### 3.1. Chính sách link: từ chối tuyệt đối đối với thao tác của agent

| Đối tượng hoặc đường truy cập | Yêu cầu |
| --- | --- |
| File/directory symbolic link | Từ chối tạo, mở/đi qua và thao tác qua link |
| Junction, mount point, reparse point dẫn hướng | Từ chối tạo và traversal |
| Hard link (cùng volume) | Từ chối tạo và thao tác qua hard link |
| Link có sẵn trong workspace, kể cả trỏ vào workspace | Từ chối, không follow |
| Link đưa vào bằng move/rename/replace/extract/copy | Từ chối |
| Đường dẫn tương đương: relative, `..`, case variant, `\\?\`, NT path | Không được lách chính sách |

**Lưu ý quan trọng:** `FILE_ATTRIBUTE_REPARSE_POINT` không phát hiện hard
link. Kiểm tra link lúc `registry()` duyệt cây (đang có trong V2 hiện tại) **không
thể** ngăn model tạo link sau đó hoặc truy cập qua API khác. User-mode path
check trước khi mở file cũng có TOCTOU/race. Nếu yêu cầu từ chối ở **cấp OS**
cho chương trình tùy ý thì phải thiết kế và kiểm chứng lớp enforcement tương
ứng (ví dụ filesystem minifilter hoặc filesystem cô lập đủ mạnh); **ACL,
restricted token và MIC không tự tạo ra chính sách “cấm tất cả link”.**

Không được nới lỏng chính sách link của workspace để chữa lỗi runtime.
Nếu Windows/Python/Node cần cấu trúc liên kết hệ thống, phải giải quyết riêng
ở **runtime image bất biến do Host tin cậy cung cấp**; không tự động cho phép
model tạo/theo link, và không tuyên bố `deny all links` toàn hệ điều hành khi
chưa chứng minh được không phá cơ chế hệ thống.

## 4. Môi trường lập trình và nơi được phép ghi

Ví dụ với workspace `D:\tools`:

| Đường dẫn/nhóm tài nguyên | Quyền dành cho agent |
| --- | --- |
| `D:\tools` | Read, Write, Execute, Delete theo cấu hình workspace |
| `D:\tools\.venv`, `D:\tools\node_modules` | Được cài package và xóa file trong phạm vi workspace |
| `D:\tools\.hh_sandbox\home`, `temp`, `cache`, `history` | Vùng trạng thái có quyền ghi, nằm **trong** workspace |
| Python/Node/SDK/compiler/DLL đáng tin cậy nằm ngoài workspace | Chỉ Read + Execute nếu được cấp |
| Profile user thật, các project khác, toàn bộ phần còn lại | Không Write/Delete/Rename; không tự sửa ACL |

Thiết lập `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`,
`PIP_CACHE_DIR`, npm cache/prefix và các path lịch sử shell tới những vùng
được cấp quyền. Không dùng profile người thật làm fallback. Trong profile
sandbox vẫn cần bảo vệ quyền truy cập; profile riêng **không đồng nghĩa** mọi
thư mục bên ngoài đều bị chặn ghi.

Để giữ yêu cầu **không ghi/xóa ngoài workspace** ở chế độ nghiêm ngặt, vùng
state có thể ghi của model phải nằm dưới workspace. Nếu Host cần giữ log,
history hoặc DB bên ngoài, Host có thể sở hữu việc lưu đó qua một giao diện
được kiểm soát; **không cấp trực tiếp quyền ghi bên ngoài cho model**. Mọi
ngoại lệ writable root phải được xem là thay đổi security policy cần phê duyệt,
không phải tác dụng phụ của `pip install`/`npm install`.

Network: cài từ PyPI/npm registry chỉ hoạt động khi policy cấp network; offline
phải dùng cache/artifact đã cung cấp. Không cấp quyền Administrator, ghi vào
`Program Files`, hoặc sửa profile user chỉ để cài dependency.

## 5. Boundary kiến trúc và điều kiện nghiệm thu

Giữ nguyên nguyên tắc **Sandbox cung cấp mechanism; Session compose**:

```text
Host/Session: chọn workspace, access, network, phiên chạy
   -> lib/sandbox: tạo danh tính/token, áp giới hạn OS, launch child
      -> Python / Node / PowerShell / native executable
         -> các process con vẫn nằm trong giới hạn OS
```

Không cho `lib/sandbox` phụ thuộc Host, Session, Terminal hoặc Python/Node.
Không biến `lib/sandbox` thành tool-specific command filter. Backend sandbox-user
nếu triển khai phải có nhánh cấu hình tường minh và không đổi âm thầm hành vi
AppContainer hiện tại.

**Bộ nghiệm thu tối thiểu, chạy bằng đúng token sandbox và workspace thật:**

1. `python` và `node` chạy được; tạo venv, cài package vào workspace và chạy
   subprocess thành công khi network policy cho phép.
2. Ghi, append, rename, replace, delete trong workspace được cấp `read_write`
   hoạt động; `read_only` phải chặn tương ứng.
3. Mọi thao tác ghi/xóa/rename ngoài workspace trả **native access denied**;
   file/thư mục đích **vẫn nguyên vẹn**. Test cả `DELETE` trên file và
   `FILE_DELETE_CHILD` trên thư mục cha, kể cả thư mục mặc định thuộc nhóm Users.
4. Lặp lại bài thử ngoài workspace qua `cmd`, PowerShell, Python (`os.remove`,
   `shutil.rmtree`), Node (`fs.rm`, `fs.rename`) và native Win32/NT calls;
   phải quan sát kết quả thật, không chỉ lỗi validation của tool.
5. Thử symlink, junction, mount point, reparse point, hard link: tạo mới,
   link tồn tại sẵn, liên kết nội bộ workspace, liên kết vượt biên, path alias,
   move/extract và race. Không chấp nhận **bất kỳ** thao tác agent nào qua link.
6. Không nới quyền bằng đổi ACL/owner/integrity, handle kế thừa, token, service
   hoặc child process; policy mạng phải theo các process con.
7. Kiểm tra directory được phép ghi không cho sửa dữ liệu ngoài workspace
   thông qua alias/hard link. Test này bắt buộc trước khi nói có OS-enforced
   workspace-only deletion protection.
8. Ghi lại kết quả trên Windows mục tiêu (NTFS và các filesystem được hỗ trợ),
   gồm tình trạng `ACCESS_DENIED` và tính nguyên vẹn của file đích. **Fail
   closed** nếu cơ chế bảo vệ không khởi tạo/không chứng minh được.

## 6. Hiện trạng so với đích

**Đã có:** Windows AppContainer + capability ACL / filesystem registry;
`registry()` từ chối các link gặp khi chuẩn bị ACL và không follow link;
Sandbox tách khỏi composition của Session.

**Chưa được xác nhận/triển khai:** backend tài khoản riêng với restricted token
và MIC theo thiết kế này; quyền xóa ngoài workspace an toàn với toàn bộ biến
thể `FILE_DELETE_CHILD`; cơ chế cấp OS từ chối mọi link đối với bất kỳ Win32/NT
code nào chạy trong sandbox; bộ integration tests chặn vượt biên đầy đủ.

Không dùng tài liệu này làm bằng chứng rằng sandbox hiện tại đã đạt các bảo
đảm trên; chỉ được nâng trạng thái sau khi triển khai **và** qua các test OS.
