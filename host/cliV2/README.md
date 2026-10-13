# CLI V2 — Session V2 only

The `host/cliV2` tree uses **only** `plugins/session-api-v2/plugin.json`,
`package/sessions_v2`, and `configs/runtimev2.toml`. It must not import,
start, or fall back to Session V1. The legacy `host/cli` is independent.

## Boot and Send

- `src/lib/model-api.ts`: Model selection through the V2 plugin.
- `src/lib/session-config-api.ts`: Calls V2 `build_session_config` (API 26)
  with **six** positional parameters. The sixth is `terminal_owner_id`,
  supplied only from the trusted conversation ID; do not remove it from the
  manifest's `input.required` list.
- `src/package/session-runner-worker.ts` owns the V2 plugin handle across
  Sends; `session-runner-local.ts` opens or reuses a persistent runtime with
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

## One-time sandbox account setup (operator only)

CLI V2 never provisions a Windows user, resets a password, or performs an
implicit elevated setup when starting/sending.

From an intentionally elevated Administrator PowerShell **under the same
Windows identity that will later run the Host**:

```powershell
& D:\homegrowh_harness\executable\sandbox_account_setup_v2.exe D:\homegrowh_harness\configs\runtimev2.toml
```

This executable composes the independent Account Sandbox and Secrets libraries.
See `../../package/sessions_v2/ACCOUNT_SETUP.md` for the optional RX grants
and prerequisites. Do **not** automatically run `--grant-read-roots`: it
can modify inheritable ACLs at C:/ and D:/.

## Start and test

```powershell
cd D:\homegrowh_harness\host\cliV2
bun install --frozen-lockfile
bun run check
bun run start -- --workspace D:\homegrowh_harness --conversation new
```

Regression `test/session-config-v2-contract.test.ts` explicitly checks API
26's six-argument Plugin Loader mapping. Persistent runtime/IPC tests live at
`plugins/session-api-v2/tests/persistent_runtime.mjs`.

Live `TerminalRun → close Session → TerminalWrite/Read in the next Send`
requires an already provisioned sandbox account and is not silently exercised
by the test suite.
