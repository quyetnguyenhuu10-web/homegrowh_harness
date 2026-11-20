# Include/import-only technical debt — acceptance report

## Selected gate and baseline

This review is based solely on `.verify-audit/run-include-import-only.mjs`, using its `directDiagnostics`, `fileRoleNamingOrPairDiagnostics`, `cycles`, and `parseOrResolutionBlockers` arrays. The original measured baseline is immutable at `.verify-audit/include-import-only-baseline-20261107.json`:

| Metric | Baseline |
| --- | ---: |
| Direct literal import/include role violations | **559** |
| C++ own-header / header-implementation pair / naming | **66** |
| Literal import/include cycles (no C++ call inference) | **3** |
| Resolution and parse blockers (uncertain, distinct from confirmed role violations) | **258** |

Final immutable narrow snapshot: `.verify-audit/include-import-only-final-20261107.json`. The generated live report `.verify-audit/include-import-only.json` is overwritten by each new checker run. Semantic edge comparisons use counted *multisets* with `[rule,file,data.target,data.specifier,data.kind,data.reason]`, not just net totals or line numbers.

| Selected narrow metric | Before | Final | Removed | New |
| --- | ---: | ---: | ---: | ---: |
| Literal role-violating include/import edges | **559** | **545** | 14 | **0** |
| C++ own-header / pairing / naming | **66** | **65** | 1 | **0** |
| Literal import/include cycles | **3** | **3** | 0 | 0 |
| Parse/dependency-resolution blockers | **258** | **258** | 0 | 0 |

**Attribution:** of the 14 direct source edges removed in the snapshot comparison, **only 7 belong to changes retained by this cleanup**: ChatGPT Web −6 and Filesystems C++ −1. The other **7** are concurrent changes to `package/chat-workspace/**` that occurred between the frozen baseline and final source scan, and **are not credited** to this batch. Those seven are the backend `attachment_store.ts`, `image_assets.ts`, `intervention_queue.ts`, `model_catalog_cache.ts`, `session_current_from_input.ts` imports of `protocol.public.ts`, and the `ui/embedded.ts` and `ui/runtime.public.tsx` imports of the Desktop Protocol Public implementation. This batch did not own, edit, test or approve them. The one C++ pairing improvement belongs to Filesystems.

The independent broader source audit was also run only as a regression guard: `.verify-audit/source-fifteenth-final-20261106.json` **1,533** vs `.verify-audit/include-import-full-crosscheck-final-20261107.json` **1,514**, **19 removed, zero added** strict findings. This wider reduction also includes concurrent changes and must not be attributed wholly to this cleanup.

## Accepted owner remediations

1. **MicroTalk (reverted, zero credit):** two substantial architecture trials temporarily achieved 6→2 direct and one→zero cycles with 14/14 tests, but created **two new full-source TS-only policy violations** via newly authored `.mjs` files. Both implementations and their test were fully restored, **6→6 direct**, one cycle remains, **12/12 baseline tests and build PASS**. [Details](results_microtalk.md).
2. **ChatGPT Web:** Public factory now owns the real plugin singleton; a read-only DPAPI credential primitive was physically extracted to remove independent consumers' dependency on the credential writer. **39→33 direct**, zero new. Typecheck/build PASS, 121 focused PASS; full suite 257 PASS/1 existing capability-map mismatch. [Details](results_chatgpt_web.md).
3. **Filesystems C++:** executable-owned toolcall JSON parser physically absorbed from a one-consumer implementation-bearing private header, without modifying the original function bodies. **19→18 direct**, **7→6 naming/pair**, zero new; Windows MSVC build, CTest 3/3 and focused Node 2/2 PASS. [Details](results_cpp_filesystems.md).
4. **Tools SDK (reverted, zero credit):** three real refactor trials were rejected: two broke existing source-path guardrail tests and introduced four new indirect Public dependency witnesses in the broad strict gate, and a third traded two old import edges for two new ones. Final **30→30 direct**, no new source edges, typecheck/build PASS, nine targeted test entrypoints PASS, full test still fails at pre-existing TerminalWrite/TerminalInput expectation. [Owner report](results_package_tools.md).
5. **Message Hub C++ (no source change):** the assigned agent did not start successfully; current owner **12→12 direct**, **18 header/pair findings unchanged**. A second, unsupervised edit was not attempted in place of missing C++ integration tests. [Owner report](results_cpp_message_hub.md).

## Reverted (not credited)

A root `src/error.h` → `src/error.shared_leaf.h` trial removed 13 old source-role includes but created 11 new `entry→shared` diagnostics under the actual selected profile. The entire root/CMake/header trial was reverted and a follow-up narrow owner audit confirmed **36→36**, zero new retained root findings. No unproven native executable behavior was accepted.

The MicroTalk source-owner split was likewise fully reverted after the full-source cross-check flagged two newly authored JS modules incompatible with the repository TS-only source policy. No temporary direct-edge or cycle improvement is credited at final. Neither the 3→3 unchanged literal cycles nor the 258 unresolved blockers were counted as fixes.

## Verification and limitations

The user-selected include/import-only gate still **FAILS**: 545 direct violations, 65 header/pair findings, three literal cycles and 258 unresolved blocker diagnostics. The 258 blockers are **not** automatically established architectural errors. Independent package/native owner tests and per-group source checks were performed; no test, checker, reference baseline, C++ call/symbol analysis or assertion was changed merely to reduce counts. Linux-only source was not edited. Live browser/Electron end-to-end coverage is not claimed unless supported by an owner report.

- **Root final regression:** `npm run verify:quick` **17/17 PASS**, including 37/37 guardrail regression tests, after all accepted owner changes and rollbacks.
- **Checker probes:** `node scripts/architecture/source_boundary_selfcheck.mjs` **55/55 PASS**.
- **Source diff:** `git diff --check` on scoped source owners and reports **PASS**; an existing CRLF normalization warning was emitted for Filesystems.
- **C++ runtime evidence:** Filesystems Debug MSVC target build PASS, focused CTest **3/3** and separate Node tests **2/2**. A full production root native executable/desktop installation was **not** rebuilt.

See [BLOCKED_RISK.md](BLOCKED_RISK.md) for the exact risks of the deferred role/entrypoint and header-pair boundaries.
