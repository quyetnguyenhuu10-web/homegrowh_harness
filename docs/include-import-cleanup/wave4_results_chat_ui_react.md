# Wave 4 — Chat UI React SDK (worker 8)

## Scope and verified result

Edited only `package/chat-ui-react/**` and this report. The immutable narrow baseline was `.verify-audit/include-import-only-baseline-20261107-wave4.json` (whole repo **323** direct, SDK owner **23**); the broad strict baseline was `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (whole repo **1,193**, SDK owner **46**).

The latest shared-tree audit found SDK **23 → 21** original direct findings, and SDK strict **46 → 44**: **zero NEW exact SDK signatures** in either profile. Of the two direct SDK reductions since frozen Wave4, **one** was completed by this worker: `src/presentation/index.ts → src/presentation/chat_container/types.ts`. The other, `index.ts → chat_container/tool_handle.ts`, had already been removed before this assignment by the previous SDK owner and is **not** credited as new work here. The broader snapshot had narrow **323 → 299**, with **0 new global narrow signatures**. Broad strict was **1,193 → 1,153**, but had **two new signatures outside this SDK owner**: `plugins/native-mcp/src/computer_entry.public.cpp` lexical `homegrowth::computer_use_v2_main` and a `TS_DYNAMIC_DEPENDENCY` at `package/plugin/src/loader/registry.ts`; global strict zero-new is **not claimed**. Independent owners were notified.

Narrow comparison used counted signatures `[rule,file,data.target,data.specifier,data.kind,data.reason]`; strict used counted `[rule,file,full data]`. Counts are the final parallel-tree snapshot, not a count of edits performed by this worker.

## Retained SDK API/export correction

- `src/presentation/index.ts` now exports the declaration-only `chat_container/types.contract.ts` and original additional type contracts (`presentation_contract.contract.ts` and `tool_renderer.types.ts`) directly, instead of re-exporting the legacy private `chat_container/types.ts` implementation module. This removes one real facade → private leaf dependency without changing the SDK's published type names, TypeScript shapes, or legacy source import path.
- The public `displayErrorMessage` is now exported through the existing **ErrorBanner Public owner**, `src/presentation/error_banner/banner.public.tsx`, which re-exports the **same** canonical `display_error.shared_leaf.ts` function. Its original `chat_container/types.ts` compatibility export stays intact. Verified the public root, legacy source-built output, and shared primitive have **identical function identity**, not copies or independently reimplemented error normalization.

Only retained source-path changes: `package/chat-ui-react/src/presentation/index.ts` and `package/chat-ui-react/src/presentation/error_banner/banner.public.tsx`. No CSS, typography, scroll, checker, test, baseline, role-name file rename, or other-owner source changes were retained.

## Validation

| Check | Result |
| --- | --- |
| `npm --prefix package/chat-ui-react run typecheck` | **PASS** (including `check:source`) |
| `npm --prefix package/chat-ui-react test` | **PASS: 14/14**; builds ESM/declarations/assets, checks isolated packed install and browser/Node headless consumers, exported API/identities, complete type contracts and source closure |
| Bundled identity proof of `displayErrorMessage` across SDK Public/legacy/shared exports using Bun | **PASS** |
| `npm run verify:quick` at repo root | **PASS: 17/17 checks**; guardrail regression tests **28 pass / 0 fail** |
| Focused existing consumer tests for Markdown, compaction, thinking, tool-group-follow | **31 pass**, 1 unrelated TUI render failure in the same Bun run (details below) |
| SDK narrow Wave4 audit | **23 → 21**, **0 new SDK / 0 new global**, one removed by this worker |
| SDK strict Wave4 audit | **46 → 44**, **0 new SDK**, two new **outside SDK** in shared-tree snapshot |
| `git diff --check` scoped to changed SDK source files | **PASS** |

## Reverted experiments and open blockers

- Tried passing the canonical `renderTool` from `ChatContainer` Public into the `RenderToolRow` leaf. The leaf → Public edge disappeared but the owning `container.public.tsx` acquired a new Public → Public import of `tool_renderer.public.tsx`, violating the exact strict gate. **Fully reverted** this experiment, retaining the original tool rendering behavior and no new SDK finding.
- The private `thinking_handle.ts`, `compaction_handle.ts`, `markdown.tsx` and `tool_group_follow.ts` files have existing independent source-path test consumers. Relocating their canonical implementations to a newly named Public file and leaving only forwarding aliases behind would produce a false reduction and risk changing test/API identities. Their remaining facade/leaf relationships were left intact.
- `plugins/chat-workspace/test/tool-handle.test.tsx` still imports the **missing** legacy source path `package/chat-ui-react/src/presentation/chat_container/tool_handle.js`. Earlier SDK changes made `tool_handle.public.ts` the canonical implementation; the pinned test now fails module resolution. Restoring it with an alias or duplicated implementation would violate this task's constraints, while moving it back would break the currently passing packed SDK public API check. This incompatibility **predated the retained edits here** and remains explicitly unresolved.
- In a consumer focused Bun run excluding that missing-path test, **31 tests passed, 1 failed** in `plugins/chat-workspace/cli/tui/test/markdown.test.tsx` with an unrelated `@opentui/solid` orphan text error in the TUI `ChatComposer`. The SDK Markdown, compaction, thinking and scroll test cases themselves all passed. No TUI source/test changes were made.
- Remaining SDK direct findings are Public → Public UI composition, private source-pinned entry exports, leaf → leaf follower and height ownership, and `shared_leaf → shared_leaf` UI helpers. These need coordinated public composition or consumer migrations that preserve real lifecycle and rendering semantics; none were hidden by a new indirection.
