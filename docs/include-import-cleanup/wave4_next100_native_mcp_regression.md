# Wave 4 next 100 — native MCP strict regression (worker 8)

## Scope and finding

- Authorized owner: `plugins/native-mcp/**` and this report only. No source changes by this worker, because a separate session was actively editing the entirely untracked plugin tree.
- Frozen narrow baseline: `.verify-audit/include-import-only-baseline-20261107-wave4.json`, **323** direct `SOURCE_ROLE_BOUNDARY` findings, **0** attributed to `plugins/native-mcp/**`.
- Frozen broad strict baseline: `.verify-audit/include-import-strict-baseline-20261107-wave4.json`, **1193** diagnostics, **0** attributed to the plugin.
- Initial strict regression: new `SOURCE_ROLE_BOUNDARY` at `plugins/native-mcp/src/computer_entry.public.cpp → src/computer_use_v2/main.cpp`, a lexical symbol-reference to `homegrowth::computer_use_v2_main` (**Public → Entry**). This is a strict symbolic relationship, **not** a narrow literal include/import finding.

## Root cause and real ownership resolution

The untracked `plugins/native-mcp/src/computer_entry.public.cpp` was a nine-line standalone `wmain` forwarding directly into `homegrowth::computer_use_v2_main`. An exhaustive source reference search found **no** CMake target or other implementation requiring this file. The real `native_mcp_computer` target in `plugins/native-mcp/native/CMakeLists.txt` composes the preexisting `src/tests/computer_use_v2_hub_entry.cpp` with `src/computer_use_v2/main.cpp`, `visual_session.cpp`, `runtime_argv.cpp`, `error.cpp`, and public native libraries. Consequently, the newly added plugin file was an **unused duplicate executable entry**, not a resident owner or published ABI boundary.

This worker notified the prime and did **not** delete or overwrite a concurrently authored untracked file. During independent CMake verification the other active session removed this unused `computer_entry.public.cpp`. The actual CMake entrypoint, resident wiring, cursor and Win32 functionality remained unchanged; the strict regression vanished with the unused implementation. This is not a disguised import, alias, dependency indirection, arbitrary symbol rename, or checker exclusion.

**Source paths edited by this worker: none.** **Source paths reverted by this worker: none.** The only retained edit from this worker is this report. The orphan deletion occurred concurrently and is credited to that other editor, not this worker.

## Exact frozen-baseline audit

After the duplicate entry was removed, compared diagnostics with multiplicity against each immutable baseline.

| Profile | Baseline → final shared snapshot | Plugin owner baseline → final | New exact signatures |
| --- | --- | --- | --- |
| Narrow include/import only | **323 → 298** direct | **0 → 0** | **0 global**, **0 plugin** |
| Broad strict | **1193 → 1151** | **0 → 0** | **0 global**, **0 plugin** |

Narrow signature comparison: `[rule,file,data.target,data.specifier,data.kind,data.reason]`. Broad strict: `[rule,file,full data]`. Both checks use a counted multiset, not just a total comparison. Global reductions reflect concurrent cleanup in other owners; **the native-MCP owner contributes no original Wave 4 narrow finding removal**. The checker reports nonzero due to existing baseline debt even when the *delta* has zero new signatures.

## Build and testing

- `cmake --build .verify-audit/native-mcp-build --config Release --target native_mcp_computer native_mcp_runner` — **PASS** under Visual Studio 16 2019 / x64; output executables at `plugins/native-mcp/native-mcp-computer.exe` and `plugins/native-mcp/native-mcp-runner.exe`. Build was performed **after** active CMake changes; target compiled the true upstream hub entry, not the deleted duplicate.
- `node --test plugins/native-mcp/tests/contract.test.mjs` — **6 PASS, 0 FAIL, 1 SKIP**. Skip: loopback HTTP connectivity is denied by the nested Session V2 PSEC environment; not evidence of a passing HTTP integration.
- `ctest --test-dir .verify-audit/native-mcp-build -N` — **0 registered tests**. Do not claim CTest coverage. The existing `plugins/native-mcp/tests/bridge.test.mjs` is a privileged nested-native sandbox integration suite and was not run as a successful top-level test.
- No source-pinned tests, checker logic, baselines, role suffixes, Linux files, or other-owner code were edited; no processes killed or mapped files forcibly overwritten.

## Result and limitations

**Strict regression resolved in the shared worktree; no new narrow or strict signatures across the repo in the final measured snapshot.** There are no original baseline narrow role findings owned by `plugins/native-mcp` to remove, so this worker correctly did not manufacture changes for the next-100 direct-reduction count.

Remaining limitations are the preexisting incomplete standalone resident Computer Use execution adapter and sandbox-restricted HTTP / full PSEC integration validation, not a new regression caused by this audit cleanup.
