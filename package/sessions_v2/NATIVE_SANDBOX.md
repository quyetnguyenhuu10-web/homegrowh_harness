# Native Session V2

Tool workers and ConPTY terminals use public `account_sandbox::run_native`,
under the current non-elevated Windows user with mandatory PSEC. The separate
account API is independent and is never a fallback for V2.

The filesystem permission source remains runtimev2:

```toml
version = 2
[permissions]
read_execute_roots = ['C:/', 'D:/']
network_access = ['none', 'internet_client']
```

These roots allow reads and execution. The workspace allows writes, modification,
rename and deletion. Explicit read-only carveouts, including runtimev2 itself,
remain protected inside workspace. Ordinary Windows user permissions remain
the baseline; the policy does not give administrator access to system files.

`network_access` in runtimev2 is a **list of valid choices**, not the current
permission. On Send, ChatContainer pushes its generic selection into
`ChatInputBuffer`, Host persists that selection to `repo.json`, and Session
Runner V2 takes the exclusive `file_lock` lease exactly as in V1: it reads
and validates the persisted value, writes temporary `pending`, then supplies
`runtime.network_access` in the native Session registration. Closing the
lease restores the original non-pending `repo.json` content.

`none` blocks native PSEC egress; `internet_client` enables outgoing
connections subject to Windows firewall rules. Each Session snapshots
its selected permission. Tool workers and new terminals receive that snapshot;
existing persistent terminals retain the PSEC network permission they were
created with, including across later Sends.

Commands use PATH/PATHEXT normally. V2 has no per-program permission list,
account password, RX bootstrap, account runner process or directory-tree scan.
`[runtime]` paths locate Harness components and do not grant permissions.
The removed `[sandbox]` account/runner table is rejected explicitly.

ConPTY uses the library's trusted console launcher deployed beside the caller.
It attaches the console before creating the model command under PSEC. This
launcher does not switch users, execute model code outside PSEC or grant any
filesystem rights. It is a Harness deployment component shared by all commands.

Children receive Windows system variables and caller PATH/PATHEXT, without
copying the host's credential/application environment. Home/cache/temp paths
are placed inside workspace.

Terminal IDs and streaming output belong to the resident runtime/conversation.
Closing Session preserves its terminals. Ending the owning runtime still ends
access to its registry. Changing an existing owner's workspace/policy is denied.

Session API V2 is version 4.0.0. Account-setup API 30 was removed; other IDs and
six-field Error envelopes are retained.

CLI V2 Host enforces a five-minute vendor inactivity deadline while a Send is
active, including before its first vendor event and while tools are running.
Only `provider/data` events carrying raw vendor SSE reset the full deadline;
Session/runtime events and locally generated provider snapshots/lifecycle events
do not reset it. Each Send owns its timer, which is cleared on completion or
manual Cancel. Expiry calls normal Session cancellation, releases the resident
lease after successful cleanup, and reports `host_cli/wait_vendor_event/timeout`
with `timeout_ms: 300000`. Cancellation/cleanup failures remain in `causes`.

## Verification

```powershell
build/package/sessions_v2/Release/sessions_v2_command_runtime_probe.exe configs/runtimev2.toml
build/package/sessions_v2/Release/sessions_v2_native_integration.exe
```

The named-command probe checks Node/Python, Python stdlib and a Python subprocess
started by Node, workspace mutation and outside create/overwrite/rename/delete
denials. The integration mocks provider transport only; it uses real Session
approval, persistent workers, Shell, ConPTY, Terminal streaming and resize. It
checks Terminal survival of Session close and exits the shell normally.
No test invokes TerminalKill.

Validated on 2026-10-13: 12/12 selected owner CTests, named Node/Python/stdin
and broker protocol probes, and the full native Session/Shell/ConPTY integration
passed. Retesting resident-runtime IPC on 2026-10-13 passed eight consecutive
runs each under Bun and Node, across close/cancel and subsequent registrations.
The earlier Node EPIPE/Win32 pipe error 2 was not reproduced; its cause has not
been established. Run native integration outside the testing agent's filesystem
sandbox: that environment denied native canonicalization of runtimev2 and Bun
dependency loading before the product flow could be exercised. CLI V2 uses Bun.

The opt-in Host regression uses the real CLI V2 worker, plugin, IPC, Session and
Shell with a local HTTP provider and a temporary credential-store entry. It checks
five successive Sends with large tool output, Cancel while a finite Shell command
is running, then another successful Send with the same conversation owner. The
child exits naturally; no test kills a process. Enable it with:

```powershell
cd host/cliV2
$env:HH_SESSION_RUNTIME_V2_INTEGRATION = '1'
bun test --preload @opentui/solid/preload test/tool-cancel-native-v2.test.ts
```

For the additional real five-minute silent-vendor check, also set
`HH_SESSION_VENDOR_IDLE_INTEGRATION=1`. It verifies automatic timeout and a
successful subsequent Send. The watchdog unit tests advance a controlled clock
to verify repeated vendor resets and rejection of internal event keepalives.

These checks have not reproduced the reported one-off tool stall; they do not
establish its cause or prove it fixed.

Root verify:quick is 6/7 and verify:semantic is 17/18. Their remaining failure
is the secret scanner being unable to read the old
`lib/account_sandbox/tests/acl_existing_exe_inheritance_probe.ps1` file blocked
by antivirus. No checker was disabled or debt snapshot regenerated.

## Existing alias limitation

PSEC is path-based. A pre-existing workspace hardlink can still modify an outside
name of the same NTFS file. V2 does not scan for these aliases. Normal-path
denials are not proof of strict physical-file containment with existing aliases.
