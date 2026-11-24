# Existing-feature regression checkpoint — BACKEND-001

Baseline: `667d0cfda1e7fd9ea28e2b26e5087f99a081d58b`.
Candidate: uncommitted `feat/backend-standalone-independence` in its existing worktree.
Authority: `D:/C/behavior-registry/INDEX.md` and the feature-specific TEST-LOCK files.
Scope: preserve implemented merger behavior; do not implement missing features or lower existing assertions.

## Corrections

- Chat-owned Guide default uses `GUIDE_TOOL.trim()`: baseline Root trimmed the same canonical bytes. Root continues to forward the admitted string exactly, including whitespace for explicitly supplied content.
- Launcher preserves legacy single runtime/protocol override propagation when the two owners use the same installation. Explicit independent installations and per-owner locators are supported without requiring path equality. Eight new targeted configuration tests.
- Existing physical Electron test accepts explicitly pinned Rust executable paths. No production renderer changes.

## Executed evidence

Root evidence: `D:/c/backend001-root-worker1-2ae96f7f84c449239c57682449188a82`.
Chat evidence: `D:/c/backend-001-chat-93790e3c41db4439a983c905ad599041/regression`.
Launcher/reference evidence: `D:/c/backend001-regression-667d0cf`.

| Test | Result | Log |
|---|---|---|
| Full isolated Root suite, physical Native included, recheck | 160 passed, 0 failed | full-candidate-bb4a-recheck.log |
| Root initial full run | transient pause/resume CreateFileW code 2; recheck passed | full-candidate-bb4a.log |
| Baseline Root full suite | 147/152 lib passed, five physical fixture failures; 7 integration tests passed | full-baseline-bb4a.log |
| Same canonical Guide and adequate context: actual simultaneous Root/Native tool fixture | PASS baseline and candidate; two overlapping conversations, same Send/turn/index/call IDs, B completes before A, mismatch/replay/progress fencing, separate durable history/seals | overlap-baseline-v2.log, overlap-candidate-v2.log |
| Final isolated Chat release build | exit 0 | build.log, build.exit |
| Full isolated Chat suite, including ignored physical tests | 233 passed, 0 failed, 0 ignored | full-suite.log, full-suite.exit |
| General JS verification (including 8 new tests) | 66 passed, 0 failed | candidate-js-final.log |
| Independent process lifecycle, negative dependencies, supervisor audit | 3 passed, 0 failed | launcher-final.log, launcher-final.exit |
| Physical Electron startup | 1 passed, 0 failed after provisioning unchanged Desktop/plugin build artifacts | desktop-final-recheck.log, desktop-final-recheck.exit |
| Selected registry JS reference tests | 8 passed, 3 failed (two load blockers, one baseline assertion failure) | registry-reference-js.log |
| Baseline navigation catalog | same missing expected exception at line 31 as candidate | baseline-navigation-catalog.log |

Root baseline physical failures: real_http_rust_root_send_and_tool_roundtrip,
real_native_cancel_during_blocked_tool_and_reuse,
real_native_pause_intervention_resume_and_send_seal,
real_native_prepared_model_request_lifecycle,
real_native_tool_broker_single_and_batch. Baseline canonical guide causes native
compaction in the small-context fixtures; candidate ownership fixtures use short
literal guides. Do not infer strict parity from these different inputs. The
same-guide overlap fixture used 65536/50000 context and passed both artifacts.

Selected registry JS reference failures: retry_backoff.test.mjs missing built
retry_backoff.js; chat-navigation-state.test.mjs missing @hh/desktop-protocol
package; chat-navigation-catalog.test.mjs assertion "Chat refuses unmatched or
duplicate Root/Chat IDs instead of inventing repository ownership" also fails
on baseline (source and test unchanged). Reference JS passing tests are not
evidence of physical dual-Rust behavior.

Final frozen binary SHA256:

- Root: B1728B68A96F59DBAB0937FB3FE07C7F8F3ACD111D4AD39F402E23A2905E6AE8
- Chat: B1849E76EC83BA164B9F8F82750BE89212B1B90FB7B8EDAD061FA160E6CD093D
- Native: BB4A175DC28698A0F204EF9E33B4BB5B18EABF588955FD5626319FFE0810EB90

Chat artifact: regression/install/hh-chat-backend.exe. Do not substitute
test-rebuilt target binaries. Existing repository Native CC2D... is incompatible
with current registration protocol (missing workspace_path); do not mistake it
for the pinned compatible Native.

## Registry assessment — partial acceptance, not certification

| Registry | Executed existing-behavior evidence | Remaining gap |
|---|---|---|
| RETRY-001 | Real Root/Native retry (503 then success); actual exact request/guide, new turn, durable history; retry parser/projection and reference command/status tests pass | A01 preference-to-Root budget and complete A02–A09 dual-Rust/UI acceptance not certified; no missing wiring added |
| HISTORY-001 | Actual history persisted and reopened after dual-Rust Send and tool; Chat conversation_views tests 5/5; overlap per-owner history passed | Existing JSON full-page history/capacity/ordering limitations predate candidate; A01–A10 bounded streaming/backpressure/capacity acceptance not certified |
| SESSION-001 | L01–L12/L14 candidate Rust tests pass; A01/A02 actual Root/Native overlap and admission replay, control/reuse/seal in separate physical tests | Dual-Rust overlap/control and complete A03–A07 failure/shutdown matrix not certified |
| TOOL-001 | L01–L03 candidate Root tests pass; actual Root/Native overlap, coordinate mutation, prefix, replay fencing; actual Chat+Root+Native Execute/List result; physical terminal delivery and executor grant tests | L04–L07 and complete A01–A08 not certified as an actual dual-Rust matrix; no UI proof of cross-view overlap |
| EXTENSION-001 | L09 existing fail-closed/staging test passed | Existing Rust Host/consent success path source gap; A01–A08 not certified; no new implementation |
| CONVERSATION-001 | L01/L02 TS reference pass; L05 Root unit pass; actual dual-Rust Execute/ListConversations and exact result identity; existing Chat agent unit tests pass | A01 partial, full SendMessage physical target modes/partial failures/recovery and UI A02–A10 not certified |
| BACKEND-001 | A01–A05 clean isolated build/runtime/lifecycle; A06 Send/tool/history partial; A08 final supervisor 3/3 and physical Electron 1/1 | A07/A09 full OS source-denial/file access trace not run; A10 full feature matrix not certified |
| GUIDE-001 | A03 string validation unit/negative controls; literal guide provider forwarding; A07 clean Root closure; A08 actual Chat canonical guide now matches baseline trim; retry fixture exact admitted guide | Full A01 sentinel via actual Chat, A02 physical file access, A04 config change, A05/A06 changed-guide sequence/overlap not certified |
| NAVIGATION-001 | Rust navigation suite 6/6; catalog reference has one identical baseline failure; source unchanged | Deferred creation and empty repository membership source gaps; no new implementation; complete A01–A13 not run |
| COMPOSER-001 | Existing Chat draft/queue/projection/coordinator tests in full suite | UI immediate-clear and automatic recovery contract source gaps; full A01–A11 not run |
| ERROR-001 | Existing Root/Chat terminal proof/fence and structured transport error tests | Native acceptance SSE and correlated error row source gaps; full A01–A16 not run |

Registry specifications were not changed. A missing feature, unexecuted lock,
blocked test, or passing subset is not a certified full feature PASS. No commit
or merge. No production provider calls or database mutations.
