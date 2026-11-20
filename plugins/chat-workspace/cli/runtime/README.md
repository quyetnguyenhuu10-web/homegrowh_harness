# CLI V2 — Session V2 only

The CLI V2 composition uses **only** public Session and Store libraries (`lib/session-runtime-v2` / `lib/conversation-store`),
`package/sessions_v2`, and `configs/runtimev2.toml`. It must not import,
start, or fall back to Session V1. The legacy `host/cli` is independent.

## Boot and Send

- `src/lib/model-api.ts`: Model selection through the V2 plugin.
- `src/lib/session-config-api.ts`: Calls V2 `build_session_config` (API 26)
  with **six** positional parameters. The sixth is `terminal_owner_id`,
  supplied only from the trusted conversation ID; do not remove it from the
  manifest's `input.required` list.
- `src/package/session-runner-worker.ts` owns the V2 plugin handle across
  Sends; the isolated `host_chat.public.ts` Session Worker mode opens or reuses a persistent runtime with
  `open_persistent_runtime` (API 31), and registers each Send as a new native
  Session in the same runtime. It closes only the Session and calls
  `release_persistent_runtime` (API 32) after clean completion/cancel.
- The resident runtime owns the conversation's native TerminalRegistry, so
  `terminalId` can survive into later Sends; incorrect owner/ACL policy reuse
  fails closed. `close_runtime` is reserved for an abnormal/explicit shutdown
  and destroys that owner's terminals.
- Native event source is `sessions_v2`, **not** `sessions`. Host DB, render,
  cancel and error projections all recognize this source.
- CLI V2 exposes only the native Account Sandbox V2 access mode. The access
  fields still persisted in `repo.json` are DB metadata, **not** input to
  the native sandbox policy. Old V1 modes are not offered.

## Native sandbox (no account setup)

Session V2 uses Windows native PSEC for each tool process, with read/execute
roots from `configs/runtimev2.toml` and write access restricted to the
Session workspace. It does **not** create a dedicated Windows account,
reset passwords, or grant inherited RX ACLs. The former
`sandbox_account_setup_v2.exe` instructions are obsolete; **do not run them**.
See `../../package/sessions_v2/NATIVE_SANDBOX.md` for the security contract.

Native C++ runtime roles now use separate processes of
`executable/homegrowth_harness.exe`: `-- session_runtime_v2`,
`-- tool_runtime`, `-- terminal_runtime_v2`, `-- credential`,
`-- shell_tool --toolcall-stdin` and `-- edit_file --toolcall-stdin`.
ConPTY uses the same image's private `--native-terminal` entrypoint.
Node and TypeScript runtime files retain their own executable/JS paths.

## Start and test

Windows start/dev use executable/job_owner.exe: Bun, Host, TUI, native
Session, tool and terminal descendants are bound to a kill-on-close Job.
When the CLI finishes or its launcher is terminated, remaining Job workers
are stopped by Windows. Direct Bun invocation bypasses the Job owner.
See ../../lib/job_object/README.md for lifecycle and limitations.

```powershell
cd D:\homegrowh_harness\host\cliV2
bun install --frozen-lockfile
bun run check
bun run start -- --workspace D:\homegrowh_harness --conversation new
```

Regression `test/session-config-v2-contract.test.ts` explicitly checks API
26's six-argument Plugin Loader mapping. Persistent runtime/IPC tests live at
`lib/session-runtime-v2/tests/persistent_runtime.mjs`.

Live `TerminalRun → close Session → TerminalWrite/TerminalManager in the next Send`
requires a real Windows PSEC-enabled runtime and is not silently exercised
by all tests.
