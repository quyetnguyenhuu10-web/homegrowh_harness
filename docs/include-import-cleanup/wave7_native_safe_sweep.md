# Wave 7 — full-repo gate sweep, native C++ safe ownership

## Authorized scope and invariant

Owned sources only: `package/sessions_v2/**`, `lib/account_sandbox/**`, `lib/sandbox/**`, `lib/filesystems/**`, `lib/event_port/**`, `lib/secrets/**`, `src/computer_use_v2/**`, and other native C++ `lib/**` except `lib/conversation-store/**` and `lib/session-runtime-v2/**`. This report is the only non-source output. No frozen baseline, architecture checker, existing test, out-of-scope implementation or running process was modified.

Frozen original references:

- `.verify-audit/include-import-only-baseline-20261107-wave4.json`: **323 direct literal** diagnostics.
- `.verify-audit/include-import-strict-baseline-20261107-wave4.json`: **1,193 broad strict** diagnostics.
- Wave6 previous observed global live **257 narrow / 1,078 strict**. A **fresh pre-edit** Wave7 full-root audit instead observed **257 narrow / 1,096 strict**. The extra strict diagnostics were independently authored changes in the shared worktree, not this native owner.

Each group was checked using the unchanged source inventory/analyzer, direct syntactic edge filter and broad strict checker. The comparisons use exact semantic **multisets** `[rule,file,full data]`, including repeated signatures, with no line-number-based signature weakening. Every retained group introduced **zero NEW narrow signatures and zero NEW strict signatures in the native owner**.

## Accepted actual import ownership refactor — Event Port

Original direct edge removed:

```
SOURCE_ROLE_BOUNDARY
lib/event_port/include/event_port
  #include "../src/error/error.shared_leaf.h"
  contract → private shared leaf
```

The public Event Port facade actually exposes `event_port::Error`, `to_json`, `Result<T>` and `Result<void>` as part of its header-level API. These **unchanged, canonical implementations and declarations** were physically moved to new `lib/event_port/include/event_port_error.contract.h`. The public `include/event_port` now includes the real public data contract, while private `src/error/error.shared_leaf.h` includes that contract and continues to own the exact existing `guard`, `exception_error` and `context_error` error-boundary implementations. `lib/event_port/CMakeLists.txt` declares the new header.

This is a source-ownership separation, **not** a file-role rename, alias, duplicate implementation or transitive private facade. All six Error fields, Result return-value layout, template/inline definitions, constructor/destructor ownership and Event Port public call syntax are preserved. The original Event Port direct score is **1 → 0**; no new narrow/strict signatures resulted. The remaining Event Port strict warnings involve the source analyzer's lexical `detail::PortDispatch::apply` references from the public dispatch template, not another literal illegal include.

## Accepted strict documentation repairs — 12 Shared Leaf units

Twelve actual native Shared Leaf units now document the precise independent users, primitive ownership and why alternatives would violate OS cause/RAII or duplicate authorities. This addresses `SHARED_LEAF_REQUIRES_JUSTIFICATION`, whose contract explicitly requires both `@shared-leaf-reason` and `@shared-leaf-alternatives`. No role suffix, body, symbol, ABI, call graph or import was changed merely to make these pass.

| Library | Canonical primitive and last-resort reason |
| --- | --- |
| `lib/account_sandbox` (1) | Exception/native Error capture plus thread-local cleanup causes shared by independent Windows capabilities |
| `lib/computer_use_v2` (3) | Thread-affine COM apartment guard, typed native error facts, owned physical-pixel snapshot for independent capture and encoder |
| `lib/file_lock` (2) | Canonical Error builder, Windows HANDLE RAII closure shared by independent lock paths |
| `lib/message_hub` (3) | One synchronized ClientState, one HubState with address/inflight ownership, one bounded binary wire codec with recursive Error |
| `lib/model_protocol` (1) | Canonical endpoint/JSON/system exception cause translation shared by request and SSE paths |
| `lib/terminal` (2) | Common native Error capture and one synchronized bounded UTF-8-aware terminal stream buffer |

Two remaining Shared Leaf justification findings are entirely Linux-only: `lib/file_lock/src/linux/native_handle.shared_leaf.cpp` and `lib/message_hub/src/linux/transport_handle.shared_leaf.h`. No Linux build/test environment was established in this Windows run, so they were left untouched rather than claiming platform verification.

## Read-only coverage and risk-rejected diagnostics

| Owner / category | Concrete reason not to force a source change |
| --- | --- |
| `package/sessions_v2/**` — 25 original direct | Session/Request/terminal callbacks share source-pinned state, cancellation/lease ownership, response framing, and schema conversions; a leaf→leaf link cannot be removed by an intermediate alias or unsafe forward declaration. Terminal `io.cpp` implementing `process.h` methods explains the own-header warning. |
| `lib/filesystems/**` — 14 direct | All remain under Linux edit/watcher implementation with intertwined transaction and file-descriptor lifetime. Windows build does not prove Linux operation equivalence. |
| `lib/sandbox/**` — 16 direct | Fifteen are Linux-only; Windows `windows/process/process_io.h → process/io_failure.h` carries atomic worker failure fields and complete native/callback error causes through async pipes. Moving it would require concurrent Linux ownership and risky worker changes. |
| `lib/secrets/**` — 2 direct | Both Linux credential/keyutils/validation leaves; no Linux validation available. The strict `wincred.h` unresolved source diagnostic refers to the genuine Windows SDK header included with angle brackets. |
| `src/computer_use_v2/**` — 1 direct | Executable `main.cpp → visual_session.h` owns cursor restoration, overlay watchdog, live job/process and ESC cancellation; moving the RAII owner into the entrypoint without complete visual regression testing is unsafe. |
| Account Sandbox header/pair strict | `filesystem_policy.h` is a source-pinned policy-test compatibility include, `create_semantics.h` contains header-only Windows IRP constants/classifier used by tests, and `windows/resource.h` contains move-only HANDLE/LocalFree RAII used by many native entrypoints/tests. Creating fake `.cpp` pairs, deleting test interfaces or relabelling them is not justified. |
| Sandbox header/pair, Windows cycle and generated config | `acl_lock.cpp` and `acl_tree.h` include `configs/registry_config.h` generated from CMake's `.h.in`, not a missing source. Windows process/job cycles are real interdependent lifecycle/ownership and require a broader process contract redesign. Linux pairs and watcher classes cannot be tested here. |
| Model Protocol `cpr/cpr.h` and other external SDK warnings | CPR is a real declared CMake dependency actively used by the SSE implementation. Replacing/removing the include would break `cpr::Session` and callback types. |
| Other `lib/**` strict | `CPP_AMBIGUOUS_SYMBOL` and `CPP_UNDECLARED_SOURCE_REFERENCE` are predominantly conservative lexical C++ references/overloads, not verified literal imports; function renaming or fake source aliases would only game detection. |

Additional **read-only** global inventory requested by prime (outside this worker's writable scope): `src/**` has **65 strict** (54 lexical SOURCE_ROLE_BOUNDARY, six INDIRECT_SOURCE_BOUNDARY, five CPP_UNDECLARED_SOURCE_REFERENCE); only the assigned `src/computer_use_v2/**` subset was writable. `package/tool_runtime/**` has **17 strict** (12 lexical Public→Public references, four Shared Leaf justifications, one header pairing); no edit there. `include/**` has **one strict** indirect witness through the public Event Port dispatch template and `lib/event_port/src/port.public.cpp`; root public header is out of scope. Other workspaces, TypeScript apps/plugins, `lib/conversation-store`, and `lib/session-runtime-v2` were not edited.

## Exact-gate attribution and foreign blocker

Initial global strict check revealed **18 new full-data witnesses relative to immutable Wave4**, all under **`plugins/codex_gateway/src/backend/**`**, especially generated `.mjs` and authored `.mts` dual source identities involving `resets` and `resets.worker`. Their rule types are `AMBIGUOUS_SOURCE_TARGET`, `JS_IN_TYPESCRIPT_SOURCE`, and `UNRESOLVED_SOURCE_REFERENCE`. These existed **before** native edits and belong to another owner. This report **does not** claim a zero-new global strict baseline while those foreign signatures remain; none was introduced by this native worker. Prime was notified.

The final one-pass live checkpoint had narrow **323 → 255**, **0 NEW** globally, and strict **1,193 → 1,062**, with the **same 18 foreign NEW** and **zero new native signatures**. Concurrent teams (including separately authored Tool Runtime justifications) account for changes in global totals beyond this worker's one direct owner removal and twelve documented Shared Leaf units. Do not attribute the global decrease to this worker.

Final owner counters from the same exact scan (original direct / strict): `sessions_v2` 27→25 / 169→147; `sandbox` 16→16 / 46→46; `filesystems` 14→14 / 50→50; `event_port` **1→0 / 11→10**; `secrets` 2→2 / 9→9; `src/computer_use_v2` 2→1 / 13→12. Except for Event Port and this worker's documented justification repairs, prior reductions in these owners were already present in the shared tree and are not credited to this worker.

## Verification

The native build was performed with existing Windows VS2019/MSVC 19.29 and CMake Debug cache, without writing to the installed production executable or terminating active processes.

- `cmake --build build --config Debug --target account_sandbox computer_use_v2 event_port file_lock message_hub model_protocol terminal --parallel 2`: **PASS**, seven native libraries, before the final Event Port contract split.
- Post-split `cmake --build build --config Debug --target event_port event_port_error_schema_test event_port_test sessions_v2 message_hub_binary_codec_tests terminal_output_test account_sandbox_error_schema_test model_protocol_estimate_test --parallel 2`: **PASS**, including a full `sessions_v2.lib` MSVC Debug rebuild against the new Event Port public contract.
- `ctest --test-dir build -C Debug --output-on-failure -R '^(event_port_test|event_port_error_schema_test)$' --parallel 1`: **2/2 PASS**.
- `ctest --test-dir build -C Debug --output-on-failure --parallel 1 -R '^(event_port_test|event_port_error_schema_test|message_hub_binary_codec|model_protocol_estimate|terminal_output|account_sandbox_error_schema)$'`: **6/6 PASS**.
- `git diff --check` over affected native source paths: **PASS**.

No Linux build, full GUI cursor test, full root CI success or new baseline was asserted. All scoped author edits preserve the existing ABI/RAII/session/terminal/error contract; the one native literal boundary removal and twelve explanatory shared-primitive justifications are the complete attributed Wave 7 contribution.
