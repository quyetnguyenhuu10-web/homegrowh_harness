# Current HH sandbox: Windows deletion probe (2026-10-11)

Independent test executable calling the actual prebuilt HH lib/sandbox,
not a simulation. No production code was edited.

## Cases

1. Registration: create a uniquely named empty fixture folder under D:\tools;
   apply read_write permissions only to that folder via sandbox::registry;
   start sandbox::process (a true AppContainer process); create/delete test files
   and directories, including ones created by the parent beforehand.
2. Reuse: start sandbox::process with a read_write capability for **D:\tools**
   obtained by reuse_permissions rather than writing any NTFS ACLs. The
   executable runs in a new fixture folder under D:\tools. Repeat the same
   operations; the AppContainer must be denied deletion of an out-of-workspace
   sentinel.
3. Existing file: the AppContainer opens D:\tools\_tool_demo.txt with requested
   NTFS DELETE access using CreateFileW, but does NOT delete or modify it.
   Compare SHA-256 before and after.

## Observed result

- Both new-registration and reuse-existing-access tests: process started,
  TokenIsAppContainer=true, exit code 0.
- Both: creating/deleting test file/dir and deleting parent-created test
  file/dir succeeds (error=0).
- Outside delete blocked (Win32 ERROR_ACCESS_DENIED, 5), sentinel preserved.
- Existing D:\tools\_tool_demo.txt: requesting DELETE access succeeded
  (error=0), content remained identical.
- D:\tools root SDDL was unchanged by reuse test.
- No fixture folders or outside sentinel files left behind.

**Initial native-only result:** direct Win32 file deletion worked using the
current read_write capability. This did not exercise the PowerShell
FileSystemProvider, whose separate failure was identified below.

## Shell / PowerShell denial reproduced (2026-10-11)

Follow-up tests reproduced the user's Remove-Item denial with disposable
file copies using the production sandbox::process and the EXISTING D:\tools
read_write capability; no volume-root ACL changes or deletions of user files.

- The native AppContainer test child can create and delete fixture files and
  folders in its workspace. It can open three preexisting terminal fixture
  executables requesting DELETE access without removing them.
- PowerShell 5.1 starts successfully with the SAME AppContainer and capability
  SIDs as the native sandbox child.
- PowerShell Remove-Item -LiteralPath (Force) fails with
  UnauthorizedAccessException for .exe, .txt and relative fixture paths.
- System.IO.File.Delete succeeds in that same PowerShell process.
- PowerShell Get-Item for the existing executable itself succeeds.
- In the AppContainer, GetFileAttributesW("D:\") returns error 5
  (ERROR_ACCESS_DENIED), while GetFileAttributesW for D:\tools, the test
  subtree and the file succeeds.
- PowerShell 5.1 exception stack points through NativeFileExists,
  FileSystemProvider.GetFileSystemInfo and NormalizeRelativePath.
- PowerShell 7 pwsh.exe (the Shell tool's first-choice binary) fails at
  the same path-normalization step and explicitly reports:
  "Access to the path 'D:\' is denied."

These results isolate a PowerShell FileSystemProvider requirement to inspect
the VOLUME ROOT during path normalization, not a missing NTFS DELETE grant
on the target executable. The current sandbox intentionally does not grant
the capability SID access to the D:\ volume root. AppContainer traversal
through a drive root does not guarantee access to its attributes.

For a known file that has been intentionally approved for deletion, the
direct System.IO.File.Delete API or Win32 DeleteFileW avoids the extra
PowerShell provider path-normalization step while retaining the NTFS security
boundary. Recursive deletion needs separate testing and link handling.
Do not broadly grant rights to D:\ just to make PowerShell Remove-Item work.

The initial native-only probe passed correctly, but did not exercise the
PowerShell provider, so it did not detect this distinct failure mode.

For failures in Host, capture the exact failing path, Win32 native error,
effective workspace path, filesystem_access value, whether apply_access used
apply=true or apply=false, capability identity and the process command.

## Constraints

The test creates/deletes *only uniquely named fixtures*, and reads an existing
file's NTFS access rights without performing DeleteFileW on that file.
The fixture registration test modifies and then releases ACLs only inside the
new test folder. Reuse mode does not register or mutate D:\tools permissions.
Do not adapt this test to destructive operations on real user files.
