# Message Hub C++ — Windows/common include audit

**RESULT: BLOCKED_RISK, no retained source edits.** Owner: `lib/message_hub/**`; documentation: this file. Immutable audit baseline: `.verify-audit/include-import-only-baseline-20261107.json`. Only literal include/import edges, source-file roles, header/implementation pairing and source-resolution blockers were considered; no C++ symbol or call inference was used.

## Baseline and observed owner results

| Exact owner diagnostic set | Frozen baseline | Live audit | Added | Removed |
| --- | ---: | ---: | ---: | ---: |
| `directDiagnostics` | 12 | 12 | 0 | 0 |
| `fileRoleNamingOrPairDiagnostics` | 18 | 18 | 0 | 0 |
| `parseOrResolutionBlockers` | 6 | 6 | 0 | 0 |

Compared owner entries using the multiset key `[rule,file,data.target,data.specifier,data.kind,data.reason]`; all three sets are **exactly unchanged**. Ran `node .verify-audit/run-include-import-only.mjs`; repository-level exit **1**, as expected for existing violations. The root aggregate changed during other owners' work (baseline 559 direct/66 naming; live 536 direct/65 naming), so those aggregate reductions are **not attributed to this owner**.

### Concrete causes

1. Six Windows sources (`src/windows/transport_{accept,connect,interrupt,listen,read,write}.cpp`) include `../transport_<operation>.h`. The matching shared declarations live in `src/`, while the implementation lives in `src/windows/`; the literal role checker marks each as a leaf-to-other-leaf dependency. The six equivalent Linux sources have the same structure and are outside this worker's edit scope.
2. Pair diagnostics total 18: six common `src/transport_<operation>.h` headers without a same-directory implementation, and six Windows plus six Linux implementation units without their same-directory own headers. These arise from the same deliberately split platform layout; they are not proof that separate C++ implementations are incorrectly linked.
3. Six `AMBIGUOUS_SOURCE_TARGET` blockers come from `src/transport_*.h` including `transport_handle.shared_leaf.h`. The audit resolver sees both `src/windows/transport_handle.shared_leaf.h` and `src/linux/transport_handle.shared_leaf.h` without the target-specific CMake include directory. Native Windows compilation resolves the active header successfully.

### Why no candidate was retained

The existing owner test `tests/architecture_test.py`, lines 13–19 and 43–46, **requires** both platform-specific `src/{windows,linux}/transport_*.cpp` paths and precisely `#include "../transport_*.h"` in all six operations. Moving Windows implementations beside the common headers or changing their own-header includes would therefore break a required test. Editing this test or the checker, touching Linux, or adding role-only aliases/dummy platform headers violates the task constraints.

The common declarations have real cross-platform callers: `server.public.cpp`, `client.public.cpp`, `client.command.support_public.cpp`, `client.reader.support_public.cpp`, `server.connection.support_public.cpp` and `server.delivery.support_public.cpp`. A Windows-only contract split without coordinating the Linux source and these consumers risks duplicate declarations, platform-specific behavior changes or hidden include edges. A standalone normalization of the ambiguous handle include can reduce six resolution blockers but would **not** reduce any exact direct/naming violations, so it was not retained under the required group acceptance rule.

### Validation

- `cmake -S lib/message_hub -B build/message_hub_worker4_audit -G "Visual Studio 17 2022" -A x64 -DMESSAGE_HUB_BUILD_TESTS=ON` — **PASS**, MSVC 19.44.35229.0, Windows SDK 10.0.26100.0.
- `cmake --build build/message_hub_worker4_audit --config Debug --parallel 4` — **PASS**, static library, server/client executables and test targets built.
- `ctest --test-dir build/message_hub_worker4_audit -C Debug --output-on-failure` — **PASS 5/5** (`message_hub_protocol`, `message_hub_binary_codec`, `message_hub_large_packet`, `message_hub_architecture`, `message_hub_client_cli`), 9.45 s.
- No author changes to `lib/message_hub/**`, no Linux edits, no source patches accepted or reverted, no test/checker/baseline changes. Existing dirty source entries (`CMakeLists.txt`, `client_state.shared_leaf.h`, `error.shared_leaf.h/.cpp`, `wire_frame.shared_leaf.h`, `windows/transport_handle.shared_leaf.h/.cpp`, `include/message_hub/detail/`) were observed and left untouched. Build output stays in ignored `build/message_hub_worker4_audit/`.

**BLOCKED_RISK:** A proper fix needs coordinated ownership of cross-platform transport contracts and the invariant tested by `architecture_test.py`, with permission to update that test after validating the new architectural contract. Without that coordination the six Windows direct edges, 18 pair findings and six ambiguous header targets should remain explicit debt rather than be hidden behind duplicate headers or renamed roles.
