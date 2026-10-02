# Sandbox errors

The public entry point is `#include <sandbox>`.

All failures use `sandbox::Error` with exactly six fields:
`source`, `operation`, `type`, `message`, `data`, and `causes`.
`data` and `causes` are always arrays. Native codes, API names, paths,
HRESULTs, exception details, and malformed registry contents are retained in
`data`. Independent failures are separate entries in `causes`.
Malformed registry contents use `body_bytes` so invalid UTF-8 bytes survive
JSON transport.

`Result<T>` contains an optional value and an optional error. Its factories
populate exactly one branch. `Result<void>` uses a present `std::monostate`
for success. Values and errors transfer ownership through the factories.

`serialize_error` and `deserialize_error` return `Result` and preserve all
fields recursively, including errors from another source. Deserialization
validates the six-field shape and retains the complete input when validation
fails. The existing JSON ADL serializer also emits the same shape.

## Configuration

`config::add(const config_option&)` returns `Result<void>`. A failed addition
is retained in `config::error()`; subsequent additions forward that error.
The initializer-list constructor retains its first error. A process with an
invalid configuration returns that original error before granting permissions
or creating a child.

## Processes

`process(process_request&)` returns `Result<void>` and fills
`request.results`, including partial stdout/stderr and lifecycle state.
A single failure is forwarded unchanged. Multiple independent failures are
collected in `causes`. A deadline produces a semantic `timeout` error with
the configured duration and any observed failures as causes.

Process exit status, start/termination flags, and per-path configuration
results remain in the lifecycle packet. A completed child with a nonzero
exit code still reports successful OS execution; callers interpret
`request.results.state.exit_code` for their own command semantics.

Windows failures retain unsigned DWORD values and original HRESULTs.
Filesystem exceptions retain both native paths and their original message.
Linux child-setup packets transport native facts to the parent, where they
are converted to the same `Error` schema. Output-worker exceptions are
captured and returned without escaping the worker thread.

Filesystem permission roots must be directories. A regular file passed to
registration fails with `unsupported_path` and `reason: not_directory`, before
ACL changes or process creation. Files beneath a registered directory receive
that directory's permission; they do not have separate capability identities.

On Windows, directory registration and release use configurable batches of
objects (the root, directories and files) per shared registry mutex acquisition;
the default limit is 1,000.
Traversal happens outside that mutex; each batch reloads durable state so it
preserves concurrent registrations of other capabilities. A separate mutex for
each capability SID serializes its refresh/release across the complete operation.
It is always acquired before the shared mutex, never while holding the shared one.

ACL writes use `SetFileSecurityW` on each object to avoid the automatic recursive
propagation performed by `SetNamedSecurityInfoW`/`SetSecurityInfo`. Directory
ACEs still permit inheritance for future children; existing DACL protection is
preserved. No parent or higher ancestor is granted a capability. Reparse points
and hard links retain the existing validation rules. See Microsoft's
[object ACL API](https://learn.microsoft.com/en-us/windows/win32/api/securitybaseapi/nf-securitybaseapi-setfilesecurityw)
and [propagation rules](https://learn.microsoft.com/en-us/windows/win32/secauthz/automatic-propagation-of-inheritable-aces).

The pending `acl_ready=false` marker is committed before the first ACL change
and remains pending between batches. Reuse rejects it until the entire refresh
succeeds. Release removes the entry only after every batch succeeds, including
explicit and inherited copies of its SID. Crashes and failures leave that marker
for a later explicit refresh/release; the persisted schema and public API stay
compatible. Linux uses Landlock and does not modify host ACL trees.

## Validation

Registry build settings live in
[`src/configs/registry.cmake`](src/configs/registry.cmake):
`SANDBOX_ACL_BATCH_LIMIT` defaults to `1000` and
`SANDBOX_REGISTRY_LOCK_TIMEOUT_MS` defaults to `5000`. Edit those defaults in
the configuration file or pass a CMake `-D` override; explicit overrides take
precedence until removed from the build cache. Both must be positive decimal
integers, for example:

```powershell
cmake -S . -B build -DSANDBOX_ACL_BATCH_LIMIT=1000 -DSANDBOX_REGISTRY_LOCK_TIMEOUT_MS=5000
```

CMake validates the settings and generates a private
`build/lib/sandbox/generated/configs/registry_config.h` from
`src/configs/registry_config.h.in`. Code and tests read the generated values;
reconfigure/rebuild after changing them. Invalid settings fail configuration with
the six-field error schema, retaining the setting and its original `value_bytes`.
Directory ACL batching is Windows-only.

Configure from the repository root with `HH_BUILD_TESTS=ON`, then run:

```powershell
cmake --build build --config Release --target sandbox_error_schema_test sandbox_registry_test sandbox_process_test --parallel 4
ctest --test-dir build/lib/sandbox -C Release --output-on-failure
```

Windows process integration tests require permission to create an
AppContainer profile. Fixtures use dedicated temporary directories and a
registry-state override.

On Windows, also build `sandbox_directory_scope_test`. It proves that file
roots are rejected without changing ACLs, directory registration, refresh/reuse,
and release leave parents and siblings unchanged, and future children inherit
the directory capability.

Also build `sandbox_registry_batch_test`. With default settings, its 2,005-file fixture checks the
1,000/1,000/6 traversal batches and observes actual ACLs while acquiring the
shared mutex between grant/release batches. It verifies pending reuse rejection,
concurrent registration preservation, future-child cleanup, and concurrent
refresh/release of the same capability.
