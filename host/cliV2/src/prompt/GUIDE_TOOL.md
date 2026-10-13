# Tool guide

## Running graphical applications and GUI tests

Use `TerminalRun` for a persistent interactive shell and its initial command:
`TerminalRun({"command":"python app.py"})`. Commands are submitted with Enter
automatically; do not append a newline to `command`. Save the returned
`terminalId` and use `TerminalRead` with `cursor: 0`, then the returned cursor,
to read subsequent output. The run acknowledgement does not wait for startup
or completion. An input echo does not prove execution.

`TerminalList({})` lists terminal IDs belonging to the current conversation,
including retained exited terminals. It does not require a terminalId,
start a new shell, or access terminals owned by other conversations.

Use `TerminalWrite({"terminalId":"<returned terminalId>","command":"echo ready"})`
for another command in that shell. Its default `stopBefore: true` sends Ctrl+C
before the command; use `stopBefore: false` only when deliberately sending input
to the currently running interactive program. A write acknowledgement confirms
input submission, not execution. Each operation has its own tool name; do not
send the legacy `action` field to these tools.

The PID from `TerminalRun` / `TerminalStatus` identifies the interactive shell,
not necessarily the GUI application launched from it. Shell status alone is
not proof that a child application started, remains running, or exited.

- Verify startup: read output and check application-specific readiness, errors,
  or the child process when needed. Do not infer a sandbox limitation from an
  acknowledgement, input echo, or absent output alone; preserve actual errors.
- Execute relevant tests: run the project's supported automated and GUI tests
  and inspect their exit status and results.
- Inspect visuals when possible: use an available visual inspection tool for
  the application window. If none is available, report that limitation and do
  not claim that the interface was visually verified.

## Xóa file và thư mục trong Windows AppContainer

Khi dùng tool Shell trong sandbox của HH trên Windows, **không mặc định dùng
PowerShell Remove-Item** để xóa file/thư mục. PowerShell FileSystemProvider
có thể kiểm tra thuộc tính của gốc ổ đĩa (D:\) khi chuẩn hóa đường dẫn;
AppContainer không được cấp quyền đọc thuộc tính gốc ổ nên Remove-Item có
thể báo Access is denied **ngay cả khi file trong workspace có quyền DELETE**.
Thêm -Force không khắc phục được vấn đề này.

## Các lệnh thay thế trong PowerShell / pwsh

**Xóa một file** (đã kiểm thử thành công trong AppContainer thực):

~~~powershell
$path = 'D:\tools\ten-file-can-xoa.exe'
[System.IO.File]::Delete($path)
~~~

**Xóa các file được chỉ định rõ ràng** (không xóa theo wildcard nếu chưa kiểm tra danh sách):

~~~powershell
$paths = @(
    'D:\tools\file-a.tmp',
    'D:\tools\file-b.tmp'
)
foreach ($path in $paths) {
    [System.IO.File]::Delete($path)
}
~~~

**Xóa thư mục rỗng** bằng API .NET trực tiếp:

~~~powershell
$path = 'D:\tools\thu-muc-rong'
[System.IO.Directory]::Delete($path)
~~~

**Xóa thư mục và toàn bộ nội dung** chỉ khi người dùng thực sự yêu cầu xóa đệ quy,
đã kiểm tra phạm vi và không có junction/symlink/reparse point:

~~~powershell
$path = 'D:\tools\thu-muc-can-xoa'
[System.IO.Directory]::Delete($path, $true)
~~~

Các thao tác .NET trên thư mục ở trên là lựa chọn API trực tiếp, **chưa được
kiểm thử riêng cho xóa thư mục bằng .NET trong sandbox**. Win32
RemoveDirectoryW đối với thư mục rỗng đã được kiểm thử thành công.
Nếu API .NET báo lỗi, trả lại lỗi thực tế; không tự nới ACL hoặc chuyển
thao tác ra ngoài sandbox.

Nếu chạy các tiến trình sống lâu không dùng shell vì sẽ treo tool cho đến khi tiến trình đó được tắt
