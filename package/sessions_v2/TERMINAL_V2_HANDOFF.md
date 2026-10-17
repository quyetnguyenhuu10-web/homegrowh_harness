# SESSION_V2_TERMINAL_NOTE — 2026-10-12

> Historical handoff. The execution backend was replaced on 2026-10-13;
> [NATIVE_SANDBOX.md](NATIVE_SANDBOX.md) is the current contract. V2 uses
> `run_native` under the caller's user, with no account setup/RX grants.
> The trusted ConPTY launcher creates only the console; the model command
> still receives mandatory PSEC. CLI V2 now uses resident APIs 31/32.
> Forced termination requires human authorization under AGENTS.md; tests
> for this migration do not invoke TerminalKill.

This is a **code handoff** for another development session working in the
same dirty/untracked workspace. Do not delete or overwrite other concurrent
changes to `package/sessions_v2`, `lib/account_sandbox`, or `package/tools`.

## Implemented

- Session V2's native `TerminalRegistry` uses a process-lifetime owner store
  keyed by the **trusted** `conversation.terminal_owner_id`. Empty ID preserves
  the previous Session-owned behavior. A different conversation never gets
  another conversation's registry; workspace, runner, sandbox account, native
  read roots, capability store and credential signature must match on reuse.
  Relevant files: `src/tool/terminal/registry.{h,cpp}`,
  `src/session/session_internal.h`, `src/tool/tool_call.cpp`.
- Registry holds copies of paths/policy, not references into a finished
  Session. Its `TerminalProcess` owns a background thread running the
  blocking `account_sandbox::run()` call. Close/cancel of a Session stops its
  tool worker but does not terminate these conversation-owned PTYs.
- `session_runtime_v2.exe` no longer treats native opcode 8 (Session close)
  as process shutdown. It accepts another register on the same IPC channel,
  with a fresh Session cancel source. **Closing the runtime transport** ends
  the native owner and requests terminal-process stop.
- `plugins/session-api-v2` now exposes:
  - API 31 `open_persistent_runtime(settings_path,terminal_owner_id)`: returns
    `{runtime_id,next_command_id}`. Reuses the same process for a subsequent
    Send in that host process.
  - API 32 `release_persistent_runtime(runtime_id)`: releases the exclusive
    Session lease without destroying the native process; refuses while a
    registered Session is still active.
  - API 12 `close_runtime(runtime_id)`: explicitly shuts down the resident
    process/IPC and drops its registry. Existing API 9 still opens a regular
    nonresident runtime. Do not silently change API 12 to mean release.
- `register_session` checks that the trusted owner ID, workspace and
  runtimev2 config path match the plugin's resident lease. The native registry
  separately checks canonical workspace and immutable sandbox requirements.
  `terminal_owner_id` is **not** an AI tool argument.
- `package/tools` now includes the seventh public function `TerminalClose`,
  whose native plan is already implemented by `package/tool_runtime`.
  `TerminalKill` now directly invokes the native sandbox-owned job termination
  operation without human approval. Registry ownership remains mandatory.
- CMake now places `session_runtime_v2.exe` and
  `account_sandbox_runner_v4.exe` into `executable/`, matching runtimev2.toml.
- V2 plugin IPC keeps the listener open through its first acknowledged
  `register_session`, then stops accepting new clients. The accepted socket
  remains alive across Sends and gets reclaimed on `close_runtime`. Prior
  immediate listener closure correlated with intermittent native
  `CreateFileW(...named pipe): ERROR_FILE_NOT_FOUND` / Node `EPIPE`
  failures during startup; additional regression runs are required for
  high-confidence reliability claims.

## Required calling sequence for a future CLI V2 adapter

1. **Once per Send:** call API 31 with the conversation ID (never workspace
   alone). It returns the same `runtime_id` on subsequent Sends, plus
   `next_command_id` to avoid reusing IDs on the IPC transport.
2. Set `config.conversation.terminal_owner_id` to that exact conversation ID.
   Keep `runtime.runtime_path` as the same runtimev2 TOML path.
3. Call `register_session`, stream/approve model requests, then issue opcode
   8 (`close_session`) or wait for the correlated `cancel_finished` event.
   **Do not** close or restart the runtime between Sends.
4. Call API 32 after Session close/cancel; the terminal remains registered.
   Continue draining the event stream only until the terminal Session's
   command_finished(close)/cancel_finished, **not** until IPC EOF (which would
   block on a persistent runtime).
5. At deliberate Host shutdown: use API 12 for each resident runtime. As with
   existing Account Sandbox, requesting stop is not equivalent to forcibly
   terminating an uncooperative native child.

**Important:** `host/cliV2/src/package/session-runner-local.ts` still uses
`plugins/session-api/plugin.json` (V1), opens a runtime per Send, resets
command IDs to 1 and closes runtime each time. It is NOT yet wired to the
resident V2 calls above. Do not claim live CLI V2 terminal persistence until
that adapter has been migrated and tested. This handoff intentionally leaves
the V1 Host source untouched.

## Evidence and remaining live acceptance

- `ctest --test-dir build -C Release -R '^sessions_v2_terminal$'` PASS:
  registry reused by owner, different owners isolated, changed sandbox
  account rejected, and existing error/schema tests pass.
- `npm run test:persistent-runtime --prefix plugins/session-api-v2`:
  native IPC register -> close -> lease release -> reopen same runtime ->
  register -> close, then Cancel -> cancel_finished -> release -> register
  again, monotonic command IDs, owner isolation, and refusal to release while
  a Session is open.
- `npm test --prefix package/tools`, plugin V2 typecheck, and manifest
  contracts PASS.
- A **real** TerminalRun -> close Session -> TerminalWrite/TerminalManager across the
  next Session is still a required live acceptance test. The machine did not
  have a configured `HomegrowhSandbox` account/credential during development;
  **do not silently run privileged account setup as part of tests**.
- Existing Windows Account Sandbox limitation still applies: pre-existing
  hardlinks in workspace are not preflight scanned/protected; creating new
  outside hardlinks/junctions remains denied by PSEC.
