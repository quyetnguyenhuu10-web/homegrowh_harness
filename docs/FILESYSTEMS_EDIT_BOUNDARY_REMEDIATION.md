# Filesystems edit transaction / matcher boundary continuation

## Scope

Fresh baseline `.verify-audit/source-next-before.json`: **1,547** whole-repository
and **68** `lib/filesystems` diagnostics. This is separate from older snapshots;
reductions already present before this run are not attributed to this batch.

Only `lib/filesystems` production ownership, its authored CMake list, a new source
regression and this documentation are changed. Public `include/fsystem`, existing
tests, Linux-specific source and the source checker are unchanged. No new Shared
Leaf, callback port, facade shim, retry, fallback or permission policy is added.

## Ownership changes

- The Windows edit operation's existing
  `edit.windows.support_public.cpp` now contains its private `edit_watcher` RAII
  declaration and method definitions. Previously that wrapper was a leaf calling
  the native `windows_watcher` leaf to start/stop a worker. There is no independent
  operation that should own that transaction-specific thread wrapper: it belongs
  to the Public edit transaction together with its source/temp/commit resources.
- Public support directly includes `windows_watcher.h` and calls the native leaf.
  The old production Windows `edit_watcher.h/.cpp` pair is removed; the Linux pair
  and separate benchmark fork implementation remain untouched.
- All watcher state fields, constructor/worker/destructor/stop bodies and timing
  constants are copied byte-for-byte. In particular, the existing ready/finished
  wait, atomic memory orders, stop deadline, join and forced-thread cleanup branch
  are **not** redesigned or claimed safer by this relocation. The native IOCP
  implementation file is hash-identical to baseline.
- The native Windows watcher header consumes the public declaration contract
  directly, rather than an unrelated empty private `watcher.h` forwarding header.
- `edit_detail.h/.cpp` is now one compiled streaming-matcher leaf: state, signatures
  and `no_occurrence` remain declared in the original private header; constructor,
  consume, finish, getters and duplicate-recording logic live in its own `.cpp`.
  The header no longer includes the unrelated empty `edit.h` forwarding header.
  Public support owns the matcher instance and supplies chunks; the matcher has
  no watcher, native IO, transaction or other leaf dependency.
- CMake compiles that common matcher unit into the library. Existing Linux and
  benchmark source paths remain valid without source edits. No public function
  signature, `EditResult`/`WatcherResult` field, numeric error/note, replace flag,
  wire format or caller lifecycle changes.

Eight matcher method bodies, signatures/constructor initializers and state fields
were compared as C++ tokens preserving literals, ignoring only formatting/comments.
The private watcher declaration/methods and pre-existing transaction implementation
were compared byte-for-byte. Source/checker/public-API/IOCP/test hashes and exact
outside-owner diagnostic records were also checked.

## Source result

| Scope | Before | Final | Net |
| --- | ---: | ---: | ---: |
| `lib/filesystems` | 68 | **62** | **−6** |
| Whole repository, isolated intermediate snapshot | 1,547 | **1,541** | **−6** |
| Whole repository, latest concurrent snapshot | 1,547 | **1,536** | **−11 total; only 6 attributed here** |

Attribution snapshot: `.verify-audit/source-filesystems-after.json`; diagnostics
outside this owner match the baseline exactly there. The later
`.verify-audit/source-filesystems-final.json` records five additional removals
outside this scope: four in Conversation Store and one in the Chat Workspace CLI
plugin-hub client. No new outside diagnostic is present. Those concurrent changes
were not authored or reviewed as part of this C++ batch and are **not** counted as
its improvement. The final source gate exits 1, **FAIL**, with 1,536 findings.
This is not a claim of six independent runtime bugs or complete architecture
compliance: CLI/protocol ownership, legacy headers and Linux dependencies remain.

## Verification

- New `tests/boundaries.test.mjs`: **2 FAIL before → 2 PASS after**, covering
  transaction-owned watcher orchestration and a direct compiled matcher leaf.
- MSVC Debug library plus `file_edit`, `watch_file`, `chunk_matcher_stress` build
  **PASS** in the existing checkout-local isolated build tree.
- Unmodified native CTests **3/3 PASS**: `file_edit_test`, `watch_file_test`,
  `chunk_matcher_stress_test`. The stress suite uses its existing oracle, boundary
  cases and 8,000 seeded random cases; no assertion or iteration count changed.
- `interference_rejection_rate` and `nowatcher_bench` fork targets both compile/link
  **PASS**, showing that extracting the matcher does not leave their existing
  private-header consumers without definitions. Benchmarks were **not run**;
  throughput, interference rates and timing/race guarantees are not claimed.
- Root `npm run verify:quick`: **17/17 PASS**. Checker selfcheck: **55 PASS**.
  Scoped clang-format for the matcher pair and `git diff --check`: **PASS**.
- No TS/Session/Host/plugin or protocol change; the separate semantic profile was
  not run. Native Linux and the full native/benchmark test matrix were not run.

Evidence: `.verify-audit/filesystems-{build,ctest,fork-build,quick,selfcheck}.log`,
`.verify-audit/filesystems-boundaries-red.log`,
`.verify-audit/check-filesystems-preservation.mjs` and the source snapshots.
