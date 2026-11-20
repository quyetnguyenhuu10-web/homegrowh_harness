# Wave 8 — native C++ deep source ownership sweep (worker-1)

## Result and exact gate

Scope was native C++ `lib/**`, `package/sessions_v2/**` and `src/computer_use_v2/**`, **excluding** `lib/conversation-store/**`, `lib/session-runtime-v2/**`, `lib/computer_use_v2/**`, and `src/computer_use_v2/main.cpp`; all foreign Host, TS, plugin, baseline, checker, and existing tests were left untouched. This report is the only non-native-source output.

Frozen Wave8 start: `.verify-audit/wave8-start-narrow.json` **260 direct**, `.verify-audit/wave8-start-strict.json` **1073 strict**. A fresh pre-edit in-memory full-root scan matched **260 / 1073** and **0 NEW** exact semantic signatures. A fresh final in-memory full-root scan returned:

| Global exact multiset `[rule,file,full data]` | Frozen Wave8 | Final live | NEW |
| --- | ---: | ---: | ---: |
| Narrow literal include/import only | **260** | **253** | **0** |
| Broad strict | **1073** | **1066** | **0** |
| Owner `package/sessions_v2/**` direct | 25 | **24** | **0** |
| Owner `package/sessions_v2/**` strict | 147 | **146** | **0** |

**This worker's attributable contribution is exactly one genuine original direct edge removed** and one Session strict signature removed. The other global decreases are concurrent workers' changes, not credited here. Both checker and baseline files were unchanged. Signature comparisons used *multisets*, not sets, retaining every nested data member and duplicate count. Lines were deliberately excluded from the signature key, not the semantic data.

## Accepted source ownership — canonical public Request contract

Removed original violation:

```
SOURCE_ROLE_BOUNDARY
package/sessions_v2/src/request/turn.h
  #include <request/request.h>
  leaf Turn data contract → peer Request operation leaf
```

Before this refactor, `TurnResult` held `CompactionResult`, forcing Turn's header to include the private `request/request.h`. Turn's implementation also invokes `sessions_v2::request` and `sessions_v2::compact_history`. Therefore the **complete** real dependency was both **native result value types** and **the Request API declarations**, not merely the two types.

The canonical `CompactionResponse`, `CompactionResult`, `request` and `compact_history` declarations (including *unchanged* default arguments, field order and initial usage values) were physically moved from `src/request/request.h` into **`include/session_request.contract.h`**. There is now **exactly one declaration/definition authority** for these public interfaces.

`src/request/turn.h` now imports `<session_request.contract.h>` directly. `src/request/request.h` remains a compatibility include of that **actual public contract**, because a substantial set of existing, source-pinned integration/behavior tests and `request.public.cpp` import that historical header. It does **not** duplicate types, create a fake implementation or forward calls to another leaf. `package/sessions_v2/CMakeLists.txt` registers the contract file. CMake and tests do not require callers to rewrite source paths.

The change retains all wire/API semantics and intermediate behavior: **no implementation body, call order, request scheduling, provider invocation, Session/Terminal lease, destructor, RAII ownership, cancellation, exception conversion, native error shape or compaction behavior was modified**. Two plain value structs retain the original exact C++ layout and defaults. The Session code and provider transport are compiled against the same types; only their owning declaration file changed.

### Gate-driven rejected first attempt

An initial trial extracted only `CompactionResponse` and `CompactionResult` to a new data-only `*.shared_leaf.h`. It reduced the literal Turn→Request import, but uncovered **seven new** `CPP_UNDECLARED_SOURCE_REFERENCE` strict signatures (Turn's true calls to `request`/`compact_history`, plus references previously hidden in other support consumers). That intermediate layout was **fully superseded and deleted**. The final canonical public Request contract contains both type and operation declarations, eliminates the hidden reliance, and passes **ZERO NEW exact global narrow and broad strict**. No temporary Shared Leaf file remains.

## Other native findings inspected but not rewritten unsafely

- **Remaining Session V2 (24 original direct).** Examples: `session_internal.h` owns `RequestDispatch`, `SessionTimeout`, `ToolCallHandler`, failure state and live `StreamingTurn` members; structural includes retain actual object layout, cancellation order and timeout/terminal leases. `streaming_turn.cpp` depends on independently tested snapshot/usage implementations and a provider turn with mutable callback ordering. `terminal/broker.cpp` depends on a real, Session-owned correlated reply assembler and model-only result formatter; `terminal/io.cpp` implements `TerminalProcess` callback methods that publish exact Event Port deltas and require a single Base64 codec. Redistributing these across leaves would require further test-proven lifetime/wire migrations, not aliases or role renames.
- **Windows Sandbox `process_io.h → io_failure.h`.** The `io_failure<DWORD>` type holds atomic native OS status, callback errors and multi-cause HHError state across concurrent stdin/stdout/stderr I/O workers. Its caller, the owning `process.windows.support_public.cpp`, constructs three simultaneous lifetime-scoped instances and collects them at termination. Forward declarations, callbacks that merely hide the leaf import, or a fake relabelled Shared Leaf were rejected. The existing source-pinned error-schema test also imports `io_failure.h`.
- **Linux-only direct imports.** The 14 Filesystems, 15 Sandbox and two Secrets leaf relationships require real Linux file descriptor, transactional edit/watch, Landlock or keyutils lifecycle verification; no working Linux CMake build was supplied. None was forced or relabelled.
- **Computer Use.** `src/computer_use_v2/main.cpp` and `lib/computer_use_v2/**` are explicitly **outside Wave8 ownership**. The remaining resident/visual lifecycle references were read-only; no GUI cursor/overlay modification, process kill or mapped executable overwrite was attempted.
- **Strict pair/lexical diagnostics.** Remaining genuinely source-pinned header-only Windows IRP policy, Session state/terminal definitions, generated CMake config includes and conservative `CPP_UNDECLARED_SOURCE_REFERENCE`/symbol references are not corrected by fabricated empty implementation files, dummy references or transitive include tricks.

## Verification (Windows VS2019/MSVC, Debug)

- `cmake --build build --config Debug --target sessions_v2 --parallel 2`: **PASS**, complete Session V2 static-library rebuild after public contract extraction.
- `cmake --build build --config Debug --target sessions_v2_turn_snapshot_test sessions_v2_request_payload_test sessions_v2_request_pause_test sessions_v2_tool_pairing_compaction_test sessions_v2_model_text_test sessions_v2_retry_request_test sessions_v2_user_intervention_test --parallel 2`: **PASS**, all seven test executable builds.
- `ctest --test-dir build -C Debug --output-on-failure --parallel 1 -R '^sessions_v2_(turn_snapshot|request_payload|request_pause|tool_pairing_compaction|model_text|retry_request|user_intervention)$'`: **7/7 PASS** (0 failures). This covers the Request/Turn seam, compaction/tool pairing, model projection, request pause, retry and FIFO intervention.
- `git diff --check -- package/sessions_v2`: **PASS**. Git displayed pre-existing CRLF normalization warnings for unrelated Terminal source, but no whitespace errors.
- Final full-root exact semantic multiset check against both immutable Wave8 starts: **0 NEW narrow and 0 NEW strict**, including every native owner and the concurrent foreign worktree.

Previous Wave7 verified Event Port error public-contract split is retained unchanged; its MSVC Debug native library and Sessions V2 dependent build and six selected native tests had passed before this Wave8 assignment. No broader GUI/system test or Linux test is claimed.

**Handoff:** Preserve the one real Request public-contract ownership consolidation. No other source change was retained, no test/checker/baseline was modified, and all remaining risky edges were left for a separately controlled, testable refactor rather than a superficial gate reduction.
