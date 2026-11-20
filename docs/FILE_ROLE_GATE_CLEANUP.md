# File-role/include-import gate cleanup — no-new-findings batch

## Acceptance rule and immutable baseline

The requested gate is the separate `file-role-include-import` audit, not the
full lexical C++ call/symbol gate. Its implementation and scope were not changed.
Baseline: `.verify-audit/file-role-cleanup-before.json` (**886 findings**).
After: `.verify-audit/file-role-cleanup-after.json` (**871 findings**).
Both gates still fail for remaining debt; a successful no-new check is not PASS
of the architecture gate itself.

| Requested gate category | Baseline | Final snapshot |
| --- | ---: | ---: |
| Direct role/include/import diagnostics | 559 | 545 |
| Naming / header-pair diagnostics | 66 | 65 |
| Parse / resolution blockers | 258 | 258 |
| Include/import cycles | 3 | 3 |
| **Total** | **886** | **871** |

The whole snapshot has **15 removed finding occurrences and 0 added**. The
comparison retains rule, file, message and all dependency evidence, ignoring only
line/column movement. It matches a **multiset**, not merely unique keys, so adding
another occurrence of an already-known bad edge also fails the acceptance check.
Cycle rotations are compared by their logical unit sets, matching the gate's own
cycle deduplication. Scope equality and recorded scanner hashes are checked.
No baseline, checker rule, suppression, owner classification or source exclusion
was modified to obtain this result.

## Changes actually authored in this batch

Seven type-only import declarations in `package/chat-workspace` now consume
`@hh/desktop-protocol/types`, rather than a mixed runtime Public facade or a
relative private source alias:

- `src/backend/attachment_store.ts`
- `src/backend/image_assets.ts`
- `src/backend/intervention_queue.ts`
- `src/backend/model_catalog_cache.ts`
- `src/backend/session_current_from_input.ts`
- `src/ui/embedded.ts`
- `src/ui/runtime.public.tsx`

The existing dependency was already declared by the consumer. The producer's
`package.json` adds one **type-only** public export to its existing declaration
contract: `./types -> ./dist/protocol.contract.d.ts`. There is no default/import
runtime target for that subpath. Existing root exports remain unchanged.

This is an additive public type entry, **not** a wire/schema or runtime API
change. The declaration contract and runtime protocol source are hash-identical
to baseline. Runtime/value imports and function/component bodies in all seven
consumers have identical ASTs. Consumer manifest and lockfile are unchanged.
No Shared Leaf, runtime forwarding layer, injected callback, retry, permission
change or deployment was introduced.

## Attribution under concurrent workspace edits

Do **not** attribute all 15 global removals to this batch. Other source owners
were changing concurrently. A second analysis takes one inventory snapshot,
clones it and restores only our seven import strings and producer export manifest
**in memory**. No working-tree files are swapped. On that fixed snapshot the full
strict checker reports **1,521 before / 1,514 after: 7 removed occurrences, 0 added**.
Those seven source-import fixes are this batch's attributable contribution; the
other eight net removals in the requested gate are outside this scope.

An earlier raw full-strict before/after comparison caught new JavaScript-source
records in concurrently changed Microtalk files. These were not hidden or reset;
the raw delta is retained. The requested gate's global no-new check passes, and
the fixed-snapshot causal check independently rejects additions caused by our
changes even while other work is present.

## Tests and artifacts

- Added `package/desktop_protocol/tests/type-port.test.mjs` and compiler consumer
  fixtures. Before implementation: **2 FAIL**. After: **2 PASS**.
- Tests prove `/types` is declaration-only, is not an ordinary runtime module
  entry, preserves the original type shapes and rejects malformed fields/owners.
- Producer build/typecheck and complete Chat Workspace typecheck: **PASS**.
- The consumer initially held an old copied local package. A normal file install
  reported up-to-date without refreshing that copy. The producer was therefore
  built/packed and installed normally without saving manifests/lockfiles or
  running install scripts. An offline attempt hit peer metadata resolution;
  standard npm resolution succeeded. No `--force`/`--legacy-peer-deps`, peer-version
  rewrite or manual node_modules source patch was used.
- Targeted existing owner suites: **70/70 PASS across 11 files**, covering errors,
  file changes/Undo, recovery, Send lifecycle, configuration and summary flow.
- Full Chat Workspace owner suite: **135 PASS / 16 FAIL**, with Bun additionally
  reporting 7 errors. Failures include native pause/worker startup, tool DSL
  coverage and an unchanged model-group fixture argument mismatch. These were
  not suppressed or asserted to be all baseline-equivalent without A/B evidence.
- Root `verify:quick`: **17/17 PASS**. `verify:semantic` was run and is **FAIL:
  51/60 checks passed**. Reported blockers include existing type-aware lint,
  packed-consumer/native suites, missing retry UI coverage and CLI regressions.
  No full-suite PASS is claimed.

## Repeatable evidence

```powershell
node .verify-audit/assert-no-new-file-role.mjs
node .verify-audit/check-type-port-causal-delta.mjs
node .verify-audit/check-type-port-preservation.mjs
node --test package/desktop_protocol/tests/type-port.test.mjs
npm --prefix package/desktop_protocol run typecheck
npm --prefix package/chat-workspace run typecheck
```

The audit scripts/reports are workspace-local verification artifacts, not a
replacement CI gate. Full records: `.verify-audit/file-role-cleanup-no-new.json`,
`.verify-audit/type-port-causal-delta.json`, `.verify-audit/role-cleanup-delta.json`,
`.verify-audit/type-port-{red,owner-tests,targeted-tests,quick,semantic}.log`.
