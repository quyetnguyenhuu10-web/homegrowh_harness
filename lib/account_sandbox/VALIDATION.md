# Validation: account_sandbox

Date: 12 October 2026. Windows native execution, MSVC Release build.

**Version note:** The original validation below was recorded before removing
the recursive writable-tree scan. Current V2 intentionally does **not**
reject pre-existing workspace hardlinks/junctions at launch. The original
preflight rejection results are historical, not current acceptance criteria.

## Changes verified

The former 1,300+ line implementation is split into 23 translation units
under responsibility folders. The largest implementation file is 219 lines
(`src/windows/token/token.cpp`). Public include contains one umbrella file: `account_sandbox`.

Production uses a dedicated non-admin Windows account with LOGON_WITH_PROFILE,
then native PSEC filesystem enforcement. The trusted parent validates/pins roots
before logon and keeps those leases for the invocation. The runner checks final
objects using prepared canonical names. Read grants and carveouts are explicit.

## Final results

| Check | Result |
| --- | --- |
| Release build of all account_sandbox targets | PASS |
| Release CTest owner suite | 15/15 PASS |
| `npm run verify:quick` from repository root | 7/7 PASS; 45 existing lint findings, zero new findings |
| Native C++ operation matrix with broad Everyone ACL | PASS |
| Python 3.11.9 and Node 24.19.0, including descendants | PASS |
| Dedicated-account Python / Node / CMake 4.2.3 | PASS |
| Normal account writes outside without PSEC | PASS (positive control) |
| Same account under PSEC cannot mutate the broad outside fixture | PASS; original control file unchanged |
| Six-field Error JSON and independent cleanup causes | PASS |
| Pre-existing hardlink in workspace | NOT PROTECTED (tested PSEC bypass; no tree scan) |
| Pre-existing junction pointing outside | PSEC denies outside target in tested case; no tree scan |
| Child creating an outside hardlink / junction | DENIED with Win32 code 5 |
| Narrow read-only carveout inside writable workspace | PASS |
| Timeout without killing child; policy still enforced afterward | PASS |
| Temporary ACL restoration | Four native status=0 results |
| Test profile / account / group deletion and fixture removal | PASS |

Native tests cover create, overwrite, append/write opens, delete, rename, replace,
mkdir/rmdir, delete-on-close, metadata mutation, moves across the boundary, and
link aliases. Reads outside succeed only through explicit native read grants.
Inside writes/rename/delete succeed. Access denials must be actual native access
errors, not missing files or arbitrary failures.

The account integration gives an outside folder Everyone Full Access, verifies
that the same ordinary sandbox account can write a control file without PSEC,
then verifies Python/Node cannot create, overwrite, append, delete, rename or
mkdir there under PSEC. That outside folder has no deny-write ACL from run().
The control file stays byte-for-byte unchanged.

## Evidence and reproduction

- [CTest log](../../build/account_sandbox/ctest_validation.log)
- [Native C++ / Python / Node log](../../build/account_sandbox/native_validation.log)
- [Dedicated-account integration and cleanup log](../../build/account_sandbox/codex_admin_validation.log)
- [Build/run instructions](README.md)
- [Codex and Microsoft source comparison](CODEX_WINDOWS_REFERENCE.md)

## Issues found and resolved

- The initial old 13-test baseline failed six tests inside the outer Codex
  filesystem sandbox with native canonical/ACL access errors. Running the same
  unchanged baseline outside that nested sandbox passed 13/13. Final owner
  verification also runs outside the outer sandbox; no old test is disabled.
- A pre-existing inside hardlink can modify the outside name of the same NTFS
  file. Current V2 deliberately **does not** scan the workspace or mitigate
  this alias; only explicit security paths are inspected. PSEC still rejects
  creating new outside hardlinks/junctions. The acceptance of this known
  limitation must not be mistaken for containment of pre-existing aliases.
- Inspecting private ancestor directories as the sandbox account returned
  ERROR_ACCESS_DENIED for C:/Users/HP. Root preparation/pinning belongs to the
  trusted parent; no extra profile ACL grant was added.
- PSEC creation under a fresh account without a loaded Windows profile returned
  HRESULT 0x80070002. Native LOGON_WITH_PROFILE made all three runtimes pass.
  The fixture deletes its own newly created profile by SID afterward.

## Scope

This change is confined to the independent native library and its tests/docs.
No Host, Session, TypeScript or plugin code was changed. Native PSEC availability
is required; unsupported native APIs return their original errors without legacy
fallback. Network/firewall policy and account installation remain caller-owned.
Windows native fixture results do not claim coverage of every filesystem driver
or the complete upstream MXC SDK.
