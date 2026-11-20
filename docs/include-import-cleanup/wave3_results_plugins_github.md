# Wave 3 — GitHub plugin include/import-only owner

**Result: reviewed all 16 frozen direct findings; 0 safe, substantive source changes accepted.** Owned scope `plugins/github/**` plus this report only. The user requested genuine dependency ownership changes, preservation of the large dirty tree, and no edits to active UI, scroll, typography/CSS, panel lifecycle/DOM source contracts, repository Git behavior, native status/diff/protocol or six-field errors. Every possible source change to one of the remaining 16 edges would require revising one of those protected behaviors/source identities or introducing an equivalent forbidden dependency. No source changes were made or attributed to this worker.

This is a factual `BLOCKED_RISK` result, not a claim of meeting the 100-finding global target. No manual suppression, file suffix changes, facade alias, duplicate SDK implementation, temporary source rewrite or test baseline edits were used to manufacture a smaller diagnostic count.

## Immutable wave 3 baseline comparison

Narrow baseline `.verify-audit/include-import-only-baseline-20261107-wave3.json` (`524` whole-repo direct, `47` naming/header pair, `3` cycles, `252` blockers) and broad baseline `.verify-audit/include-import-strict-baseline-20261107-wave3.json` (`1469` whole-repo strict) were treated read-only.

The narrow checker `node .verify-audit/run-include-import-only.mjs` was run and the output compared to the immutable baseline by exact diagnostic multiset `[rule,file,data.target,data.specifier,data.kind,data.reason]` (including duplicates). The strict checker `node scripts/architecture/check_source_boundaries.mjs --language all --format json --max-diagnostics 0` was compared by full `[rule,file,data]` exact signatures.

| Audit category | Frozen owner | Checked owner | New owner | Removed owner |
| --- | ---: | ---: | ---: | ---: |
| Literal direct includes/imports | 16 | **16** | **0** | **0** |
| Header pairing / file-role naming | 0 | **0** | **0** | **0** |
| Parse/resolution blockers | 6 | **6** | **0** | **0** |
| Broad strict diagnostics | 22 | **22** | **0** | **0** |

Observed whole-repo narrow snapshot during this worker: direct `524 → 490` (zero new exact direct), naming/pair `47 → 26` (zero new), parse blockers `252 → 251` (zero new), literal cycles `3 → 3`. Broad strict snapshot: `1469 → 1402` (later `1401`), including one new strict diagnostic **outside** `plugins/github/**`: `CPP_AMBIGUOUS_SYMBOL` for `run_platform` at `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp` in the concurrent checkout. Whole-root numbers reflect the changing shared dirty checkout; this worker did not make or claim those changes. The GitHub owner remains unchanged from the frozen wave 3 baseline.

## Investigation of the 16 direct findings

All source/callers were inspected before deciding whether an edit could legitimately remove the dependency. The findings fall into these protected groups:

1. **Five Public-to-Public UI composition edges.** `changes/changes.public.tsx` imports the live `RepositoryTree`, `useChangesExplorer` and `FileDiffView` operations; `split_layout.public.tsx` imports the tree and diff presenters. Those are real React components and hooks, not types or removable source artifacts. Folding a whole view into another Public, renaming its role, replacing it with a generic wrapper or moving its hooks would alter active review UI/selection, tree expansion, diff states, measurements or renderer lifecycle. These exact five imports remain.

2. **Three panel bootstrap/source identity edges.** `panel/embedded.runtime.tsx` imports the original `panel_view.tsx` compatibility source and the sole `divider.ts` install/cleanup operation; `panel/main.tsx` also imports that original `panel_view.tsx` path. These are active entrypoints; the embedded runtime must install the divider, synchronously mount a React root via `flushSync`, and clean up on close. Inlining the divider implementation would touch DOM/pointer/lifecycle code. Directly swapping to another Public path leaves a new forbidden leaf→Public edge and violates the exact original source identity. No modification was made.

3. **Two real client/error-notice edges.** `panel/client.ts` invokes `reportPanelError` in `error_state.ts` on failed HTTP/RPC calls, preserving the original thrown HHError object; `panel/error_banner.tsx` uses that same state module for `useSyncExternalStore`, ordered bounded notices, unsubscribe and 10-second timeout cleanup. The test suite checks error identity, duplicate polling, terminal nested causes, timer count, banner dismissal and DOM semantics. Removing these dependencies requires a real owned Public composition of the RPC client and banner with explicit event/error injection through the active UI; a new global callback/event bus or a renamed state module would merely hide ownership and risk behavior. No change attempted.

4. **Two lazy-loaded Changes contract edges.** `panel/panel_view.public.tsx` has a type query and a dynamic import of `changes/changes.public.tsx`; these are the actual lazy React view loaded only after Git repository status is resolved. A disconnected manually restated type or a barrel hop would not fix the dynamic Public-to-Public load. Refactoring this boundary would change the active panel bundle split, loading/error reporting and source contract and is excluded.

5. **The stable compatibility `panel/panel_view.tsx` edge.** It re-exports the real `GitPanel` from `panel_view.public.tsx` so standalone/desktop test imports retain their original identity. Deleting or moving that compatibility path would break existing source consumers, while a bare suffix/role change is prohibited. This is one exact finding.

6. **The repository Public owner edge.** `panel/plugin.public.ts` imports `openRepository` from `repository/directory.public.ts`. The latter owns a substantive stateful repository capability: validated root, lazy directory enumeration, symlink protection, Git statistics, branch refs, caches, abortable loads and release. `plugin.public.ts` owns instance/watch/server lifecycle and invokes the real repository operation for initial open and switch. A directory leaf implementation cannot replace that orchestration truthfully; duplicating the Git operations or changing the backend-to-repository handoff would affect file security and current Git/protocol behavior. This is one exact finding.

7. **One foreign SDK compatibility import.** `explorer/fileIcons/vscodeIcons.ts` re-exports the actual file icon function from `package/file-explorer-icons`. Its original path is consumed by both Git tree and diff and by tests. Removing the wrapper would require rewriting active UI imports and breaking source-path consumers; copying the icon code/data is prohibited. One finding remains.

8. **One foreign plugin-language runtime import.** `panel/embedded.ts` imports `createPluginLanguage` from the genuine Desktop Protocol Public implementation. The operation owns attached DOM roots, locale switches, `MutationObserver`, attributes and cleanup. Replacing it with a different prebundled browser adapter would change behavior, and moving it into this plugin would duplicate the protocol implementation. The embedded bootstrap DOM/lifecycle contract is explicitly protected. One finding remains.

The 16 findings sum exactly: `5 + 3 + 2 + 2 + 1 + 1 + 1 + 1 = 16`. The six strict unresolved/provenance blockers from Batch 14 remain unchanged, principally the foreign six-field error-contract runtime and typography/build provenance; resolving their ownership requires cross-owner evidence outside this assigned scope.

## Verification — exact results

| Validation command (GitHub owner unless stated) | Result |
| --- | --- |
| `npm run typecheck` | **PASS**, TypeScript no-emit |
| In-memory esbuild with the original typography plugin and production options: renderer main/panel, lightweight embedded boot, code-split embedded runtime, backend plugin and Electron entries | **PASS**, respectively 4, 2, 403, 1 and 2 compiler outputs; `write:false`, no `dist` artifact written |
| `bun test --timeout 30000 tests/overview-contract.test.ts tests/overview-live.test.tsx tests/overview-rpc.test.mjs tests/panel.test.tsx tests/error-banner.test.tsx tests/directory.test.ts tests/icons.test.ts` | **23 PASS / 0 FAIL**, 156 assertions; original Git/RPC, 16+ MiB diff, native repo path, error metadata and timers |
| `npm test` (full GitHub package suite) | **44 PASS / 4 FAIL**, 330 assertions, 48 tests in 18 files; all four failures already documented in Batch 14 before this wave |
| `git diff --check -- plugins/github` | **PASS** on the existing tree (no worktree edits by this worker) |
| No-artifact check `Test-Path plugins/github/.wave3-memory-only` | **False**; compiler output was kept in memory |
| `npm run verify:quick` at repository root | **17/17 PASS**, including **37/37 guardrail regression tests**; repo-wide strict diagnostic audit remains failing as measured above |

**Exact existing full-suite failures**, reproduced with no authored source/test changes:

- `tests/background.test.ts` — two cases read missing `package/chat-workspace/src/presentation/chat_container/theme.css` (ENOENT, foreign owner old path).
- `tests/embedded_layout.test.ts` — one case expects the obsolete exact text `registered = { id: extensionId, dispose, switchLifecycle, language }` inside foreign Host `view_contribution_owner.ts`, while the actual Host now retains `tabMode` as well.
- `tests/embedded_layout.test.ts` — one case reads missing foreign `package/chat-workspace/src/presentation/navigation/split_layout.css` (ENOENT).

These are preexisting stale cross-owner source fixtures and were not modified to force a green suite. No Linux-specific tests or native platform code were changed. No Electron interactive or browser screenshot run was claimed. Root `npm run verify:quick` finished **17/17 PASS**.

## Change and rollback accounting

- **Retained source changes:** none.
- **Reverted trials:** none; potentially unsafe proposals were rejected at review, before any source mutation.
- **Only authored output:** `docs/include-import-cleanup/wave3_results_plugins_github.md`.
- **Skipped deliberately:** active React/scroll/typography/CSS, DOM mounted panel and divider source, source identity aliases, native Git status/diff watcher behavior, foreign `package/` and `host/` source, tests/checker/baselines and Linux implementation.

The 16 real GitHub owner findings are **BLOCKED_RISK** under the user's current constraints and remain explicit debt. Prime should not count them toward the requested 100 confirmed removals, and should use other independent owners where verified reduction is available.
