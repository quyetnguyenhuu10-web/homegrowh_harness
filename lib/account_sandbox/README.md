# Account Sandbox (Windows)

Independent C++20 library. It is not connected to Homegrowh Host or Session.
The caller supplies a dedicated non-admin account. A trusted runner logs on to
that account with LOGON_WITH_PROFILE, then creates a child with a native Windows process security
environment (PSEC). The child and its descendants may write only in workspace.

## Responsibilities

The only public include is `#include <account_sandbox>`. Detail headers stay
under `src/`, alongside their implementation.

| Location | Responsibility |
| --- | --- |
| `src/run.cpp`, `src/worker.cpp` | One account invocation and trusted runner entry |
| `src/error/` | Six-field Error, JSON preservation, native codes and cleanup causes |
| `src/windows/access/` | Explicit security-path validation and workspace/carveout ACL leases (no recursive workspace scan) |
| `src/windows/capability/` | Explicit optional per-workspace capability SID store |
| `src/windows/identity/` | Account/SID lookup and token metadata |
| `src/windows/network/` | Explicit WFP policy lease scoped to a Windows account SID |
| `src/windows/desktop/` | RAII private desktop |
| `src/windows/policy/` | PSEC 1.0 filesystem and network wire specification and native ownership |
| `src/windows/process/` | Argument transport, quoting, environment, attributes, launch and diagnostics |
| `src/windows/provisioning/` | Explicit group membership and read/execute ACL operations |
| `src/policy/` | Private pure filesystem decision model for contract tests |
| `src/testing.cpp`, `src/windows/token/` | Native probes and legacy token diagnostics |

No retry, account creation or Session orchestration is hidden in the library.
Native-user PSEC network policy belongs to each `run_native()` request;
separate-account WFP provisioning remains an explicit independent lease.

## Native-user network access (PSEC)

`run_native(const native_request&)` directly enforces `network` in the
Windows Process Security Environment (PSEC). No WFP administrator privileges
or host-wide firewall modifications are required:

```cpp
account_sandbox::native_request request;
request.workspace = LR"(D:\workspace)";
request.executable = L"python";
request.network = account_sandbox::network_access::internet_client;
auto result = account_sandbox::run_native(request);
```

- `network_access::none` (default): PSEC egress default deny. No network
  capability is added.
- `network_access::internet_client`: PSEC egress default allow **and**
  the `internetClient` capability, per Microsoft's MXC PSEC encoder.
  Machine firewall rules remain authoritative; no additional network ingress
  or host-loopback permission is granted.
- The setting is passed through the trusted ConPTY launcher to the PSEC child;
  the unrestricted trusted launcher is not the model-controlled process.
- Invalid numeric modes fail closed with the existing six-field Error schema.
- A separate-account `run()` does **not** consume the inherited network
  field. A non-default setting is rejected so that a caller cannot mistake it
  for an installed WFP lease.

Verified on Windows using the same `run_native()` PSEC path and a direct TCP
connect to `1.1.1.1:443`: both the native process and a descendant were
blocked with `none`, and both connected successfully with `internet_client`.
The test uses a positive host-network control first; machines without network
access report `NOT_RUN`, rather than claiming a successful live test.

```powershell
build/account_sandbox/Release/account_sandbox_native_network_test.exe --live
```

This network test establishes the observed IPv4 outbound behavior only,
not a complete independent audit of IPv6, UDP, ingress, loopback, or process
escape attempts.

## Separate-account network policy (standalone WFP API)

The account-based sandbox cannot reuse Sandbox V1's AppContainer
`internetClient` capability. It instead exposes a WFP policy for a
**different Windows account SID**:

```cpp
account_sandbox::account identity;
identity.name = L"dedicated_sandbox_user";
auto policy = account_sandbox::acquire_network_policy(
    identity, account_sandbox::network_access::none);
if (!policy) {
    // Read policy.error (source, operation, type, message, data, causes).
}
// Keep *policy.value alive while all sandbox processes run.
// Explicitly call policy.value->close() to check cleanup status.
```

- `none`: six native WFP `FWP_ACTION_BLOCK` filters with
  `FWPM_CONDITION_ALE_USER_ID`, on IPv4/IPv6 ALE outbound connect, inbound
  accept and listen. Filter installation is transactional: partial installation
  rolls back. It covers traffic from processes running under that user SID,
  regardless of whether they were started by `account_sandbox::run()`.
- `internet_client`: no additional WFP deny filter. This does not override
  Windows Firewall or existing deny rules and does not guarantee connectivity.
- Changing mode means closing the old lease and acquiring a new one; this
  is **not** a per-process mode. Concurrent runs sharing a SID share its rules.
- WFP changes require the appropriate elevated WFP permissions; errors include
  the original WFP status. No silent fallback, global firewall disable, or
  automatic privilege escalation.
- WFP uses a dynamic session: closing the lease, ending the owner process, or
  calling `close()` removes its filters. Therefore it is **not** a durable
  security policy for a detached process after the owner exits. If the WFP
  engine restarts, the policy must be re-established before trusting isolation.
- This WFP API is deliberately **not wired** into `run()`, `run_native()`,
  any Host, or any Session. The separate-account caller must explicitly
  acquire and retain its lease; the separate-account PSEC request does not
  automatically install WFP policy.
- `network_policy_test` covers validation/RAII/API errors. An end-to-end
  privileged WFP connectivity probe has not yet been certified.

## Filesystem contract

- `workspace` is writable by default; `write_paths` adds only explicitly
  approved external writable files/directories for subsequent native PSEC
  launches. Volume roots and overlaps with workspace/carveouts are rejected.
- `read_only_paths` explicitly grants native read/execute access to runtime
  dependencies and outside files. Include runtime directories and required
  Windows paths. The library does not hardcode C:/D: grants.
- `deny_write_paths` supplies read-only carveouts, including narrower paths
  inside workspace. Delete, rename and replacement remain denied there.
- The trusted parent validates and pins **explicit security path components**
  (runner, workspace root, cwd, grants/carveouts) before ACL changes; the runner
  consumes their prepared names. **No recursive workspace scan is performed.**
- **Known V2 limitation:** pre-existing hardlinks within workspace **or within
  a dynamically write-granted directory** are **not protected**. A hardlink can
  alias a file outside both writable roots on the same NTFS volume; writing
  the inside name can modify that outside file, even with PSEC. Therefore
  path-based write isolation is not a guarantee of physical file-object
  isolation. Pre-existing descendant reparse points/junctions are not preflight
  scanned either; a tested junction to an outside path is denied by PSEC, but
  this does not establish protection for every reparse variant.
- PSEC continues to deny **creating** hardlinks/junctions targeting outside
  workspace; tests explicitly retain those negative cases.
- PSEC enforces the boundary even when an outside ACL grants account/Everyone
  Full Access. Legacy WRITE_RESTRICTED token modes are diagnostics only.
- Unsupported native APIs or policy creation errors return their actual
  HRESULT/Win32 facts. There is no token/ACL fallback.
- Jobs are assigned atomically at process creation, without kill-on-close.
  Timeout returns the wait status and process ID in Error. A child can still be
  running and retains native filesystem restrictions. The caller owns further
  process lifecycle decisions; the library never forces a kill.
- Temporary ACLs are restored by RAII. Cleanup errors remain independent causes
  alongside the original Error. Capability ACLs persist only when the caller
  explicitly sets `private_capability_store`.
- When `private_capability_store` is set, its store and one missing immediate
  parent (such as `sandbox_state/capabilities`) are created on first use.
  Existing path ancestors are checked for reparse points; deeper missing
  ancestor chains fail closed. The private store itself receives a protected
  host/SYSTEM-only DACL.

`result.error` is authoritative on failure and preserves `source`, `operation`,
`type`, `message`, `data[]`, and `causes[]`. Older result fields are compatibility
and diagnostic fields; use `if (result)` for success. Value-returning APIs throw
`ErrorException` carrying the same envelope.

## Build and verify

Requires Windows SDK, C++20, and the nlohmann_json 3.12.0 CMake package. The
runtime requires native PSEC support. Using this repository's prepared dependency:

```powershell
cmake -S lib/account_sandbox -B build/account_sandbox -Dnlohmann_json_DIR="$PWD/build/dependencies/external/nlohmann_json/src/hh_dep_nlohmann_json-build"
cmake --build build/account_sandbox --config Release --parallel 4
ctest --test-dir build/account_sandbox -C Release --output-on-failure
npm run verify:quick
```

Run token/ACL tests outside another filesystem sandbox. Installed runtime probes:

```powershell
build/account_sandbox/Release/account_sandbox_native_policy_test.exe <python.exe> <node.exe>
```

The native test creates disposable fixtures with deliberately broad Everyone
ACLs. It verifies both allowed and denied operations, the explicitly unprotected
pre-existing hardlink case, denied creation of new outside links,
read-only carveouts, descendants and timeout without termination. The elevated
full-account test separately checks production account logon, Python/Node/CMake,
ACL restoration and profile/account/group cleanup.

See [CODEX_WINDOWS_REFERENCE.md](CODEX_WINDOWS_REFERENCE.md) for comparison and
[VALIDATION.md](VALIDATION.md) for observed results and limits.

## Command names and PATH

`request.executable` accepts a bare executable name such as `L"node"` or
`L"python"`, a path relative to `working_directory`, or an absolute path.
The trusted runner resolves a bare name under the sandbox account using the
caller's captured `PATH`, then launches the resulting executable with PSEC.
Discovery does not grant access: `read_only_paths` and Windows ACLs still apply.
Children also receive the caller's `PATH`/`PATHEXT`; HOME, APPDATA and temporary
files remain redirected to the workspace.

The separate-account `run` API intersects PSEC with that account's Windows ACLs.
Its caller must prepare that account's ordinary access.

## Native caller API

`run_native(const native_request&)` uses the current non-elevated Windows user
and mandatory PSEC. It resolves commands through PATH, supports streaming stdio
and ConPTY, and uses the supplied filesystem roots and workspace. It does not
provision accounts, grant RX, change ACLs, create runner argument files or scan
directory trees. Unsupported enforcement preserves the original native Error;
there is no account or unsandboxed fallback.

`grant_write(native_request&, const std::filesystem::path&)` stages one existing,
absolute writable file/directory for **the next run_native process launch**.
It validates and canonicalizes the path, rejects reparse points in its ancestor
chain, multiply-linked files, volume roots, workspace overlap, and overlaps with
`deny_write_paths`. Duplicate grants are idempotent. Failures leave the
request unchanged and return the six-field `Error`. PSEC `fs_read_write`
contains workspace plus staged `write_paths`; `read_only_paths` remains
unchanged. The API never changes a live PSEC environment or OS ACLs.

This generic C++ API has no knowledge of Session, tool names, or UI decisions.
Any caller (including a Session layer) must carry the updated request into
its next process launch. See
[the native Session contract](../../package/sessions_v2/NATIVE_SANDBOX.md).
