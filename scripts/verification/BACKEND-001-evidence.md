# BACKEND-001 evidence checkpoint

Base: `667d0cfda1e7fd9ea28e2b26e5087f99a081d58b` (`feat/rust-backends-integration`).
Candidate: uncommitted diff on `feat/backend-standalone-independence`, independent worktree. Main worktree untouched.
Registry: `D:/C/behavior-registry/backend-independence/TEST-LOCK.md` and `guide-tool-content/TEST-LOCK.md`.

## Frozen build and executable evidence

Root evidence directory: `D:/c/backend001-root-worker1-2ae96f7f84c449239c57682449188a82`.
Chat evidence directory: `D:/c/backend-001-chat-93790e3c41db4439a983c905ad599041`.
Launcher evidence directory: `D:/c/backend001-prime-evidence-667d0cf`.

Both `cargo build --locked --release` runs used isolated package source and new target directories, exit 0. Root `source.sha256.txt` / `build.log`; Chat `source-manifest.csv` / `build.log`. Tests/docs changed after initial source freeze; production implementation unchanged. Cargo test rebuilt the Chat target binary with test feature unification; the original release is preserved at `chat-install/hh-chat-backend.exe` and is the physical-test input.

| Artifact | SHA-256 |
|---|---|
| Root `target/release/hh-root-transport-g4.exe` | `B1728B68A96F59DBAB0937FB3FE07C7F8F3ACD111D4AD39F402E23A2905E6AE8` |
| Chat `chat-install/hh-chat-backend.exe` | `394A4BD518C6C37EAA09E826222CDD233E2BDEFB299DECA4A38AB15E1F4E1FCB` |
| Compatible installed Native `C:/Users/HP/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe` | `BB4A175DC28698A0F204EF9E33B4BB5B18EABF588955FD5626319FFE0810EB90` |
| Stale repository Native `D:/homegrowh_harness/executable/homegrowth_harness.exe` | `CC2DC68B79E4C6EE222FFDBE100C5792BC1BFDCEDDCDECDE84753DFF7A9C21D2` |

The stale Native binary failed actual registration with `missing session config field: workspace_path`. Current Native source no longer has that session config field and requires a private tool executor route. Compatible installed Native passed actual provider/Guide/tool tests without changing the public contract. Preserve both failure and success logs (`physical-guide.log`, `physical-guide-bb4a.log`).

## Acceptance assessment (not full certification)

| Case | Evidence/status |
|---|---|
| A01/B02 | Clean Root build PASS, frozen files and hashes. |
| A02/B03 | Clean Chat build PASS, frozen files and hashes. |
| A03/B05 | PASS: standalone actual authenticated catalog/create/history/SSE, fresh storage, empty CWD, EOF exit 0 (`root-smoke.log`). |
| A04/B06 | PASS: independent Chat local prefs and real structured ConnectionRefused for unavailable Root, no fake remote result. |
| A05/B01/B07/B10 | Physical isolated process lifecycle and peer restart/reconnect PASS; separate PIDs, listeners and storage; supervisor OS process-tree snapshot captured. Idle restart only. |
| A06/B11 | Actual plain Send and Execute/ListConversations dispatch/result, provider context, EOF, seal, history and reopened Chat PASS (`physical-chat-tests.log`, `physical-tool-test.log`). Full feature matrix not inferred from these cases. Root-only actual control tests supplemental (`physical-control-bb4a.log`). |
| A07/B09 | PARTIAL: isolated installations and cleared fixture HH_* paths, missing required config/Native negative controls PASS; original source tree was not physically denied to all processes. |
| A08/B12 | Physical production supervisor startup with separate Rust binaries, actual bootstrap and OS process tree; no Node/Bun/Electron backend subprocess in snapshot. This is backend-only check, not Electron UI regression. |
| A09/B04/B09 | PARTIAL: package manifest/lockfiles, source hashes, local include paths, explicit config/protocol/Native, missing-dependency failure. Full OS file-access trace not captured. |
| A10/B11 | NOT COMPLETE: full RETRY-001/HISTORY-001/SESSION-001/TOOL-001/EXTENSION-001/CONVERSATION-001 acceptance on the independent dual-Rust path remains required. In particular current Root tool_policy.rs returns an Extension dependency error; do not call Extension acceptance PASS. |

Final frozen-artifact supervisor/lifecycle/negative-control run: `physical-launcher-frozen-tree.log`, exit 0, 3/3. OS snapshot supervisor PID 13008, Root 33224, Chat 55652, Native children 40380 and 53168. Root/Chat/Native SHA-256 matched the frozen artifacts above. The intermediate test-built Chat binary run (`physical-launcher-lifecycle-bb4a-tree.log`) is not the frozen release proof.

Supplemental Root-only physical tests with compatible Native BB4A: Guide/provider/tool roundtrip 1/1, control 4/4 (cancel blocked tool and reuse, pause/resume/intervention and seal, prepared model request lifecycle and reuse, registration/close with SQLite), retry 1/1 (exact original guide/request, attempt 1 to 2, durable history); all exit 0. Logs `physical-guide-bb4a.log`, `physical-control-bb4a.log`, `physical-retry-bb4a.log`. These are not substitutes for A10 dual-Rust acceptance.

## GUIDE-001

Chat owns embedded `assets/GUIDE_TOOL.md`; public Send uses `model.staticConfig.conversation.context_prompt`. Root requires a string (empty permitted), rejects missing or wrong types before allocation, preserves literal content, and has no production compile-time Guide dependency. Root physical provider test checks exact fixture Unicode/whitespace and Chat physical tests check the embedded Guide across actual provider calls. Focused Root 1/1 and Chat 7/7 tests passed. Full A01–A08 Guide acceptance, especially changed Guide during retry/overlap and OS file-access audit, is not certified by these tests.

## Reproduction

From the candidate worktree, `node scripts/verification/build-standalone-backends.mjs D:/c/<new-evidence-directory> both` creates new isolated Git repositories and build targets. It rejects output directories inside either source checkout or main repository. This script was syntax/negative-control checked; the reported builds were independently executed with the worker frozen manifests.

Set explicit `HH_ROOT_EXECUTABLE`, `HH_CHAT_EXECUTABLE`, `HH_NATIVE_EXECUTABLE`, and optionally `HH_BACKEND_PROTOCOL_FIXTURE`; run `node --test scripts/verification/backend-standalone-launcher.test.mjs`. The test copies the artifacts and protocol files into clean temporary installations, uses actual processes and captures Windows process tree via the launcher diagnostic. Never point fixtures at production storage.

No full BACKEND-001 certification or merge is authorized by this checkpoint alone.
