# Windows AppContainer deletion proof of concept

Independent native Windows experiment. It is **not wired into the HH runtime,
Session, plugins, host or CMake build**.

## Verified behavior on Windows 11

The program creates a fresh AppContainer profile with the Win32 API
CreateAppContainerProfile, grants its unique package SID access using NTFS
DACLs (SetEntriesInAclW / SetNamedSecurityInfoW) and creates a real
AppContainer process through STARTUPINFOEXW and
PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES.

The test uses D:\tools as the workspace and its own source directory as
an out-of-workspace control. For safety:

- The workspace root is granted only non-inherited traverse/attribute access.
- A **new uniquely named test directory** under the workspace receives full,
  inherited file/directory access. Existing user files in the workspace are
  never touched.
- A copy of the test executable is placed in that directory and launched with
  the AppContainer SID. This avoids granting the AppContainer access to the
  implementation source directory.
- Inside the AppContainer, the program creates and deletes its own files and
  nested folder; it also deletes a file and an empty folder created beforehand
  by the parent process.
- It attempts to create a file and delete a file and folder in the outside
  control directory. They must all fail at the OS boundary. On the observed
  Windows 11 run, deletion failures returned ERROR_ACCESS_DENIED (5).
- The parent verifies the outside sentinels survived. It then deletes only
  known, uniquely named fixtures, revokes the temporary root grant and calls
  DeleteAppContainerProfile.

**Results:** two successful real-process smoke-test runs, including the final
extended case. The final case returned FINAL=PASS, exit code 0, with
appcontainer=1, all in-workspace create/delete checks true and all external
write/delete checks false.

## Build (Visual Studio developer terminal)

From the repository root:

~~~bat
cl /nologo /EHsc /std:c++17 /W4 /DUNICODE /D_UNICODE /Fe:tests\appcontainer_probe\appcontainer_probe.exe tests\appcontainer_probe\main.cpp Userenv.lib Advapi32.lib
~~~

Run from the repository root:

~~~powershell
.\tests\appcontainer_probe\appcontainer_probe.exe D:\tools D:\homegrowh_harness\tests\appcontainer_probe
~~~

The second path must exist and be **outside** the selected workspace. The
program creates only its own uniquely named sentinel files/directories there.
The first path must exist and must not itself be a reparse point.

## Scope of proof and limitations

This specifically demonstrates OS-enforced allow/deny for Windows filesystem
creation and deletion. It does **not** prove a production-grade sandbox for
arbitrary executables, symbolic links/junction escapes, device access,
registry access, networking, IPC or an entire directory tree with pre-existing
files. The explicit inherited full-access ACE was placed on the unique probe
subdirectory only, not on all of D:\tools.

For a production sandbox, make permissions explicit for the actual selected
workspace, audit file links/reparse points, check transitive process execution,
use correctly scoped capabilities, and test negative cases across drives and
protected Windows locations. All successful parent-side OS permission changes
must have reliable failure cleanup; a full security review is still required.

Relevant Microsoft documentation:
https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer
