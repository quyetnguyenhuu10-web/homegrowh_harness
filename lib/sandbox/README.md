# Sandbox

The public entry point is `#include <sandbox>`.

All failures use `sandbox::Error` with exactly six fields: `source`,
`operation`, `type`, `message`, `data`, and `causes`. Native codes, API
names, paths, HRESULTs and exception details remain in `data`; independent
failures remain in `causes`. Both fields are always arrays.
Serialization/deserialization preserves the complete shape and cause tree.

`Result<T>` contains either a value or an error. `Result<void>` uses a present
`std::monostate` for success. Factories transfer ownership into the result.

## Configuration and processes

`config::add(const config_option&)` returns `Result<void>` and retains its first
failure in `config::error()`. Invalid configuration returns that original
failure before granting permissions or creating a child.

`process(process_request&)` fills lifecycle state and partial stdout/stderr.
Native launch, IO, cleanup and timeout errors remain available in both the
returned Result and process results. A nonzero child exit code is a successful
OS execution; callers interpret `results.state.exit_code`.

Filesystem policy roots must be directories. A file root returns
`unsupported_path` with `reason: not_directory`. Files reached beneath a root
receive the root's permission identity. Links are rejected.

## Direct native filesystem modes

```cpp
enum class registry_mode : std::uint8_t { refresh, reconcile };
registry_result registry(const std::vector<registry_request>& requests, registry_mode mode);
release_result release(const std::filesystem::path& root);
release_result release_all(const std::vector<std::filesystem::path>& roots);
```

`process_request.workspace_registry_mode` and `runtime_registry_mode` default to `reconcile`.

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
`release(root)` derives both access identities directly from the supplied root
and removes their explicit and inherited ACEs across the reached tree.
`release_all(roots)` accepts an explicit caller list.

Linux checks objects with `lstat`, rejects symbolic and hard links, and
validates the current tree in both modes without changing host permissions.
Native Landlock rules for the validated roots are created for each child.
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
cmake --build build --config Release --target sandbox_error_schema_test sandbox_registry_test sandbox_process_test sandbox_directory_scope_test sandbox_registry_batch_test --parallel 4
ctest --test-dir build/lib/sandbox -C Release --output-on-failure
```

Windows process tests need permission to create an AppContainer profile.
Fixtures use dedicated temporary directories. Linux process fixtures should
be linked statically or explicitly grant the child runtime-library directories.

Registry tests cover exact-policy skips, targeted repairs, inheritance, direct
release, HANDLE lifetime, link rejection, unchanged destination ACLs, path errors
and absence of persistence artifacts. Windows directory-scope tests preserve
parents/siblings. Batch tests cover more than two batches and concurrent
independent identities without losing either capability's ACEs.
