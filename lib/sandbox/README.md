# Sandbox

**Sandbox V2 security design notes:**
[docs/SANDBOX_V2_SECURITY_NOTES.md](../../docs/SANDBOX_V2_SECURITY_NOTES.md).
This is a proposed Windows sandbox-user / workspace-only mutation policy,
including mandatory OS-level link denial and acceptance tests. It is **not**
an assertion that the current AppContainer backend already enforces it.

The public entry point is `#include <sandbox>`.

All failures use `sandbox::Error` with exactly six fields: `source`,
`operation`, `type`, `message`, `data`, and `causes`. Native codes, API
names, paths, HRESULTs and exception details remain in `data`; independent
failures remain in `causes`. Both fields are always arrays.
Serialization/deserialization preserves the complete shape and cause tree.

`Result<T>` contains either a value or an error. `Result<void>` uses a present
`std::monostate` for success. Factories transfer ownership into the result.

## Configuration and processes

### Experiment: existing EXE with parent-only ACE

**Corrected in-process access check (11 October 2026):** A launched AppContainer
process is not proof its own token can open the executable. The diagnostic was
revised so the child calls `CreateFileW(GENERIC_READ)` on its own pre-existing
EXE and an adjacent pre-existing payload, calls `FindFirstFileW` to enumerate
the directory, and attempts `CreateFileW(GENERIC_WRITE, CREATE_NEW)` on a
new file. All run inside the child with `TokenIsAppContainer` verified, against
fresh runtime fixture directories whose ACL inheritance was disabled and
limited to the host user before the EXE and payload were copied.

Observed (Win32 error 5 is `ERROR_ACCESS_DENIED`):

| Runtime grant | Child `CreateFileW` EXE | Child `CreateFileW` payload | Enumerate folder | Create new file | Existing-file ACL modified |
| --- | --- | --- | --- | --- | --- |
| None | Denied (5) | Denied (5) | Denied (5) | Denied (5) | No |
| Parent only, `NO_INHERITANCE` | Denied (5) | Denied (5) | Allowed | Denied (5) | No |
| Parent with `OI`/`CI` inheritance | Allowed | Allowed | Allowed | Denied (5) | Yes |

All three cases created and ran a process successfully; all 3 child access
measurements and the read-only write denial checks passed (`TEST_EXIT=0`).
**Conclusion:** launching an executable is a different access check from
opening it for read in the sandboxed process. An ACE on the parent directory
alone does not grant read access to existing children; an inheritable ACE can
grant access but updates existing files. A genuine no-recursive-ACL solution
cannot be inferred from a successful `CreateProcessW` result.

**Stronger fresh-repository follow-up (11 October 2026):**
Created a new, never-registered Git repository solely for the test at
`build/v1_parent_exe/hh_v1_fresh_repo_20261011_A`. Each newly-created runtime
subfolder had inheritance disabled and a DACL granting only the current host
user, **before** copying `existing.exe` into it. Ran V1 `sandbox::process()`
with a test-only in-memory capability binding, without `registry()` or any
workspace-specific capability ACE on the EXE, and included an explicit
**no-capability-grant** control group. Child checks `TokenIsAppContainer`.

```text
NO_GRANT_FILE_ACL_CHANGED=0
NO_GRANT_FILE_HAS_CAPABILITY=0
NO_GRANT_PROCESS_STARTED=1 EXECUTED=1 EXIT=0
PARENT_ONLY_FILE_ACL_CHANGED=0
PARENT_ONLY_FILE_HAS_CAPABILITY=0
PARENT_ONLY_PROCESS_STARTED=1 EXECUTED=1 EXIT=0
INHERIT_FILE_ACL_CHANGED=1
INHERIT_FILE_HAS_CAPABILITY=1
INHERIT_PROCESS_STARTED=1 EXECUTED=1 EXIT=0
TEST_EXIT=1 (expected diagnostic fail: ungranted control unexpectedly ran)
```

This is a **negative security finding**: creating an executable process, and
even checking its AppContainer token, does NOT establish filesystem read access
restrictions in the intended manner. The parent-only experiment is inconclusive
because the ungranted control executed equally well. Do not claim that a
folder-only ACL grants access to existing child executables. A subsequent test
must explicitly attempt `CreateFileW(GENERIC_READ)` against an existing child
and then test writes/deletion. The fresh repo is intentionally left under the
build tree for inspection; all ACL modifications were fixture-local.

`tests/parent_only_exe_test.cpp` independently builds and runs against the
Windows V1 `sandbox.lib` via `tests/parent_only_exe_standalone/CMakeLists.txt`.
It copies its EXE into a new temporary fixture **before** adding any test
capability ACE, and runs the child through `sandbox::process()` after checking
`TokenIsAppContainer` in the child. It bypasses normal `registry()` deliberately
using a test-only in-memory capability binding, so this is **not** a supported
public API workflow.

Observed on Windows build 26200:

```text
PARENT_ONLY_FILE_ACL_CHANGED=1
PARENT_ONLY_FILE_HAS_CAPABILITY=0
PARENT_ONLY_PROCESS_STARTED=1 EXECUTED=1 EXIT=0
INHERIT_FILE_ACL_CHANGED=1
INHERIT_FILE_HAS_CAPABILITY=1
INHERIT_PROCESS_STARTED=1 EXECUTED=1 EXIT=0
```

Even the parent-only ACE case executed successfully; **this is not proof that
an ACE on the directory grants execution of arbitrary previously-existing
children**. Existing grants to AppContainer-compatible Windows principals may
permit execution independently of the per-workspace capability. The preexisting
EXE security descriptor changed on both paths when using `SetNamedSecurityInfoW`,
even though the parent-only case had no capability SID on the EXE. Thus this
experiment specifically **does not** prove zero child ACL writes by Windows.
Standard directory inheritance propagates to existing files and may update
each descriptor. `NO_INHERITANCE` does not extend directory permissions to
child EXEs. For runtimes lacking existing compatible ACLs, folder-only ACEs
are not a sufficient general runtime-access solution.

Filesystem access is one enum: `filesystem_access::{none, read_only, read_write}`.
`config(path, access)` and `config::add(path, access)` retain their first failure
in `config::error()`. Invalid configuration returns that original failure before
creating a child.

`registry()` registers permissions and reports every filesystem-path failure in
`registry_result.path_errors`. `process()` only uses permissions: it never calls
registry, scans a tree, repairs ACLs or checks whether registration happened.
Missing grants surface naturally as `ACCESS_DENIED`/`EACCES` in child/tool results.

### Windows: path-only ancestor traversal

For paths such as `D:\projects\workspace`, the optional
`registry_request.traverse_ancestors = true` (or the last, default-false
argument to `apply_access`) grants the **same per-workspace capability SID**
only `FILE_TRAVERSE` on `D:\projects` (and any intermediate directories
**below the drive root**). The drive-root `D:\` ACL is never modified;
Windows normally permits traversal using `SeChangeNotifyPrivilege`.
Each ancestor ACE has
`NO_INHERITANCE`: it grants **no** directory listing, file read, file write,
child access, or ability to open unrelated directories. The normal
`read_only`/`read_write` ACLs continue to apply exclusively inside the
registered workspace tree. No whole-drive recursive traversal is performed.

For example:

```cpp
auto prepared = sandbox::apply_access(workspace,
    sandbox::filesystem_access::read_write, true,
    sandbox::registry_mode::reconcile, true /* traverse_ancestors */);
```

The option is **off for direct sandbox callers** and enabled by Host's V2
Session configuration. `apply=false` never changes ancestor ACLs and fails if
the requested traversal ACE was not previously registered. `release_permissions`
revokes the per-capability ancestor ACEs below the volume root. Ancestor DACL
changes may require `WRITE_DAC`; a denial is reported against the exact
ancestor and is never replaced with a broad drive grant. All ancestors are
validated as real directories (no reparse points) before any ACL is changed.

This option grants only path traversal. A program that tries to enumerate
`D:\` still does not acquire listing rights from this capability; existing
independent privileges/ACEs are not removed by this feature.

```cpp
sandbox::config workspace_policy{
    workspace,
    sandbox::filesystem_access::read_write};
auto registration = sandbox::registry(
    {workspace, sandbox::filesystem_access::read_write},
    sandbox::registry_mode::reconcile);
// After handling registration errors:
auto bound = workspace_policy.use(registration);
// Handle bound.error, then prepare the process request.
sandbox::process_request request;
request.config = workspace_policy;
// Set executable/runtime_config and IO, then call sandbox::process(request).
```

Sandbox exposes two operations: `registry(registry_request, mode)` registers one
root/access, and `process(process_request&)` runs one child. Session owns arrays of
workspace/config entries and sequential registration orchestration.
`config::use(registry_result)` binds a matching successful resource entirely in
memory. It neither grants permissions nor reports missing registrations. Process
retains `config`/`runtime_config`; registration modes belong only to registry.
`config::requests(path, access)` matches exact filesystem declarations;
`config::filesystem_bound()` reads whether all declared roots have resources.
Both are memory-only helpers for caller orchestration. Process does not call them.
Network is independent of filesystem config and comes from
`process_request::network`; it needs no registry call.

`process(process_request&)` fills lifecycle state and partial stdout/stderr.
Native launch, IO, cleanup and timeout errors remain available in both the
returned Result and process results. A nonzero child exit code is a successful
OS execution; callers interpret `results.state.exit_code`.

### Detached process (Windows and Linux, explicit opt-in)

`launch_detached(detached_process_request const&)` is a separate primitive from
`process()`. On Windows it does **not** create or assign a Job Object and
retains the same AppContainer security-capability policy as `process()`. On
Linux it uses double-fork/`setsid()` without `PR_SET_PDEATHSIG(SIGKILL)`,
while retaining Landlock filesystem restrictions and the same seccomp network
policy as `process()`. Both platforms return
`detached_process_info{process_id}` after native startup (and on Linux, after
successful `execv` acknowledgement). The caller does not wait for the child
to finish, and the API does not own its lifetime.
Closing the launcher does not kill the child via this library. Existing
`process()` behavior and kill-on-job-close guarantees are unchanged.

The detached child's standard streams are independently connected to `NUL`
on Windows or `/dev/null` on Linux;
there are no caller-owned pipes that break when an Agent Session ends. This API
does **not** provide terminal I/O or process termination: a persistent terminal
owner will need to establish its own long-lived IPC/ConPTY and lifecycle rules.
The caller must supply explicit `config`, `runtime_config`, and `network`
permissions, as for `process()`; this function does not run `registry()` or
modify filesystem ACLs. The library does not create a manager or restart a child.

```cpp
sandbox::detached_process_request request;
request.executable = executable;
request.arguments = {"--worker"};
request.working_directory = workspace;
request.config = bound_workspace_config;
request.runtime_config = bound_runtime_config;
auto launched = sandbox::launch_detached(request);
// Handle launched.error or use launched.value->process_id.
```

If the caller is already inside an external Job Object, Windows is asked to
launch the child with `CREATE_BREAKAWAY_FROM_JOB`. Launch fails if the relevant
Job forbids breakaway. Windows may keep other ancestor/system Job memberships;
this API does not claim to remove those memberships. The library does not
modify any Job's limits. For survival after Agent Session shutdown, call this
from an independent long-lived owner **outside the Agent Session's Job**.

On Linux, the launcher reaps only the intermediate fork. The independent child
belongs to its own session and is reparented when the intermediate exits;
a CLOEXEC status pipe reports failures from `chdir`, Landlock, seccomp, and
`execv` before the API acknowledges the launch. Extra inherited descriptors
are marked close-on-exec with `close_range(CLOSE_RANGE_CLOEXEC)` to avoid
holding the former Agent Session's IPC and other resources open. This avoids reporting success
for a child that never entered its requested executable. It does not bypass
external cgroup or service-manager termination rules.

Linux detached terminals may explicitly set `allow_pty_devices=true`. This
grants only file read/write on the `/dev/ptmx` device and `/dev/pts` PTY slaves
under Landlock, which are required by `forkpty()`; no other filesystem
permissions or network rights are widened. The default is `false`, including
for all non-terminal tools.

Filesystem policy roots must be directories. A file root returns
`unsupported_path` with `reason: not_directory` from registry. Files reached beneath a root
receive the root's permission identity. Links are rejected.

## Direct native filesystem modes

```cpp
enum class registry_mode : std::uint8_t { refresh, reconcile };
registry_result registry(const registry_request& request, registry_mode mode);
// registry_result: optional registered permission, optional final_error, path_errors.
```

On Windows, `refresh` applies the capability ACL to every reached object.
`reconcile` reads native metadata and DACLs and skips an object only when
current access and future inheritance match the requested policy exactly.
Missing, denied, over-granted or incomplete capability scopes are repaired and
verified after writing. Native read/write failures retain their original errors.

Each object check opens one HANDLE and uses `GetFileInformationByHandle` plus
`GetSecurityInfo`. An unchanged object needs no ACL construction or write.
`SetFileSecurityW` updates each object without automatic recursive propagation.
All unrelated identities and the original DACL protection state are preserved.
Current-object access and directory/file inheritance are checked separately:
`OBJECT_INHERIT_ACE`, `CONTAINER_INHERIT_ACE` and `INHERIT_ONLY_ACE` keep their
native meanings. A separate effective ACE plus an inherit-only ACE is valid.

Symbolic links, junctions/reparse points and hard-linked files are rejected
with `unsupported_path` at the encountered path. Root path components are
checked before canonicalization, and traversal never follows directory links.
Link destinations receive no ACL changes.

Registration and release use a kernel mutex per capability SID across the
operation, then a shared kernel mutex for each batch. Traversal occurs outside
the shared mutex. Other identities' ACLs are read afresh under that mutex.
The shared mutex is `Local\\Sandbox.FilesystemAcl`; the per-capability mutex
adds `.Capability.<SID>`. No operation reads or writes a state file, journal,
pending marker, cache, inventory or disk lock.

`registered_permission.updated_objects` counts actual Windows ACL writes.
Native revocation helpers remain private library fixture cleanup; sandbox has no
public batch/release operation or hidden inventory.

Linux checks objects with `lstat`, rejects symbolic and hard links, and
validates the current tree in both modes without changing host permissions.
Registry retains native directory handles through shared RAII resources in the
returned permissions/config. Each child consumes these handles for Landlock;
process never opens or validates their paths again. Config without bound resources
contributes no filesystem grants, while an empty Landlock domain still restricts
the child. Keep runtime-library grants explicit for dynamically linked children.
Release cannot undo a running child's
Landlock domain. See the
[Linux Landlock API](https://www.kernel.org/doc/html/v6.6/userspace-api/landlock.html).

## Build and validation

Batch and mutex limits live in `src/configs/registry.cmake`:
`SANDBOX_ACL_BATCH_LIMIT=1000` and `SANDBOX_REGISTRY_LOCK_TIMEOUT_MS=5000`.
CMake validates positive integers and generates a private configuration header.
These are build settings, not registration state.

Configure from the repository root with `HH_BUILD_TESTS=ON`, then run:

```powershell
cmake --build build --config Release --target sandbox_error_schema_test sandbox_registry_test sandbox_process_test sandbox_detached_process_test sandbox_directory_scope_test sandbox_registry_batch_test --parallel 4
ctest --test-dir build/lib/sandbox -C Release --output-on-failure
```

On Linux, also build `sandbox_detached_linux_test` and run it through CTest;
it verifies survival after normal launcher exit and `SIGKILL`, Landlock
filesystem isolation, seccomp network denial, and native setup errors.

Windows process tests need permission to create an AppContainer profile.
Fixtures use dedicated temporary directories. Linux process fixtures should
be linked statically or explicitly grant the child runtime-library directories.

Registry tests cover exact-policy skips, targeted repairs, inheritance, direct
release, HANDLE lifetime, link rejection, unchanged destination ACLs, path errors
and absence of persistence artifacts. Windows directory-scope tests preserve
parents/siblings. Batch tests cover more than two batches and concurrent
independent identities without losing either capability's ACEs.
Process tests cover native denial without registration and successful use after
explicit registration; link/file-root rejection is tested on the registry API.
