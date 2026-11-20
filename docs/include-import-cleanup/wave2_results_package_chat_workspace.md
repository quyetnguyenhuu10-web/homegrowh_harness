# Wave 2 — include/import-only cleanup: package/chat-workspace (Worker 3)

**Disposition: 2 substantive ownership groups accepted; 1 unsafe trial reverted.**

Scope: **only** `package/chat-workspace/**` and this report. Frozen direct baseline: `.verify-audit/include-import-only-baseline-20261107-wave2.json` (whole repository 545 direct, 65 naming/pairing, 3 cycles, 258 parser/resolution blockers). Cross-check baseline: `.verify-audit/include-import-full-crosscheck-final-20261107.json`. No tests, gate/checker, expected assertions, foreign owner files, launch identities, SDK package manifests or Linux-specific code were changed.

## Final gate results

The ad-hoc `node .verify-audit/run-include-import-only.mjs` was used without modification. Owner findings were compared to the immutable baseline as **exact multisets**, keyed `[rule, file, data.target, data.specifier, data.kind, data.reason]` (not by line counts, C++ symbol inference or author-described behavior).

| Owner metric | Frozen baseline | Final | Delta |
| --- | ---: | ---: | ---: |
| Literal direct `SOURCE_ROLE_BOUNDARY` findings | **119** | **116** | **−3** |
| Newly added direct signatures | — | **0** | |
| Naming/pairing findings | **0** | **0** | **0** |
| Parser/resolution blockers | **53** | **53** | **0** |
| Full strict owner findings | **236** | **233** | **−3** |
| New full strict owner findings | — | **0** | |

The narrow checker still exits nonzero at repository level (many unrelated and residual findings). Its global cycle count was **3→3**, with no new owner direct/naming/blocker violations. The full strict cross-check was run read-only via `node scripts/architecture/check_source_boundaries.mjs --language ts --format json`, comparing owner diagnostics against the frozen full cross-check by the multiset `[rule, file, data.target, data.specifier, data.kind, data.reason, data.analysis]`; **zero new strict owner diagnostics**. The global strict source readout is not claimed to pass, and external concurrent worker changes are excluded from this owner's delta.

**Exactly three removed original direct signatures (all `SOURCE_ROLE_BOUNDARY`, kind `import`):**

1. `package/chat-workspace/internal/event_dispatcher/src/session_commit_journal.ts` → `package/chat-workspace/internal/event_dispatcher/src/journal_codec.ts`, specifier `./journal_codec.js`.
2. `package/chat-workspace/src/backend/context_usage.ts` → `package/chat-workspace/src/protocol.public.ts`, specifier `../protocol.public.js`.
3. `package/chat-workspace/src/backend/previous_context.ts` → `package/chat-workspace/src/protocol.public.ts`, specifier `../protocol.public.js`.

No existing direct finding was exchanged for an added one. Strict owner direct and indirect verification is independent of the narrow ad-hoc gate.

## Accepted group A — one authoritative portable Session journal codec

**Exact changed files:**

- **Added / real implementation moved:** `package/chat-workspace/internal/event_dispatcher/src/journal_codec.shared_leaf.ts`.
- **Kept stable original codec source path:** `package/chat-workspace/internal/event_dispatcher/src/journal_codec.ts`, now a compatibility re-export of the same three implementation identities `encodeJournal`, `decodeJournal` and `isPortableJournal`.
- **Changed actual consumer import:** `package/chat-workspace/internal/event_dispatcher/src/session_commit_journal.ts`.

The complete existing ~150-line graph codec implementation was **physically moved**, not duplicated or replaced with a naming-only alias. It is a pure deterministic serialization primitive: preserves BigInt, typed arrays, cycles, checksum and exact portable byte format across Node and Bun. The Session journal continues to own the separate stateful `fsync`, atomic publication, native legacy V8 read fallback, cleanup/error aggregation, sequence ordering and SQLite ACK policy; the codec contains no filesystem or Session side effect. The original `journal_codec.js` consumer-facing artifact path remains valid and delegates to the single actual implementation.

This is a justified Shared Leaf because Node and Bun journal readers, writer and direct byte-format compatibility checks share a process-neutral format, whereas Session lifecycle/file I/O must remain independent. Moving the codec into the journal writer itself would bind format compatibility to persistence and prevent independent validation; copying a second codec could corrupt recovery.

**Per-group validation:** internal event dispatcher `npm run typecheck` **PASS**, `npm run build` **PASS**; `node --test tests/journal-format.test.mjs` **3/3 PASS**, including >1 MiB graphs, corrupt checksum, unreadable old V8 bytes and Bun→Node compatibility. Exact narrow audit **119→118**, new 0, owner strict **236→235**, new 0.

## Accepted group B — native Session event payload guard, not Desktop Public request logic

**Exact changed files:**

- **Added:** `package/chat-workspace/src/backend/session_event_record.shared_leaf.ts`.
- **Updated:** `package/chat-workspace/src/backend/context_usage.ts`.
- **Updated:** `package/chat-workspace/src/backend/previous_context.ts`.

These are independent pure native-Session event projections: one decodes actual `context_usage` and `declare_request` reports; the other validates an exact closed native Session checkpoint for history reuse. Both previously imported `object` from the full `src/protocol.public.ts` facade, pulling the Desktop Host/request/render Public implementation into simple native history leaves. The new `sessionEventRecord` is a **single small process-neutral primitive owned by native Session data validation**, used by both leaves with no imports, state, renderer, Session mutation, database or network dependency.

The guard exactly retains the original record predicate (reject null/arrays/nonobjects), while the owner leaves keep all their original event-specific failure rules and types. `context_usage.ts` already had a runtime-independent event contract and continues to reject invalid timestamps/usage values; `previous_context.ts` keeps the same fingerprint, original config, closed Session proof, history count, owner and completed turn checks. No fallback/estimate, new recovery policy, duplicate process authority or UI change was added. The independently published Desktop protocol request validator remains untouched.

**Per-group validation:** `npm run typecheck` in `package/chat-workspace` **PASS** (includes `npm run check:source`); focused `bun test tests/model-response-proof.test.ts tests/history-recovery.test.ts tests/session-config.test.ts tests/summary-lifecycle.test.ts` **20/20 PASS**. One-off runtime parity check **PASS** for the old Desktop `object` predicate on null, arrays, records and other primitives; usage event decoding for number/string/BigInt; malformed payload handling; valid completed-checkpoint reuse; and invalidation by a later send with a different run owner. Owner narrow **118→116**, 0 added; strict **235→233**, 0 added. No test source or assertion was edited.

## Rejected / fully reverted trial — generic attachment byte store

**Trial paths, all restored to their previous dirty source state:**

- `package/chat-workspace/src/backend/attachment_store.ts` (original real implementation retained, same import and exports).
- `package/chat-workspace/src/backend/image_assets.ts` (restored literal `./attachment_store.js` import).
- Created then deleted `package/chat-workspace/src/backend/attachment_store.shared_leaf.ts`.

The trial physically moved actual content-addressed storage/atomic streaming/hash/error cleanup into a shared byte primitive while preserving old source exports. Typecheck and focused file/error tests **25/25 PASS**. However, it introduced a **new direct** `SOURCE_ROLE_BOUNDARY` from `attachment_store.shared_leaf.ts` to `package/error_contract/error.d.mts` via `@hh/error-contract`. The full strict gate also added that direct finding and one `RUNTIME_SOURCE_NOT_PROVEN`. Even though the owner direct total temporarily decreased, the zero-new-signatures rule made this unacceptable. **Reverted the entire trial**, with no copied error normalizer, forbidden new primitive or changed six-field errors retained.

## Validation status and factual failures

| Check | Result |
| --- | --- |
| Main package `npm run typecheck` / `npm run check:source` | **PASS** |
| Main package `npm run build` | No build script is defined; no build success claimed |
| Internal event dispatcher `npm run typecheck` / `npm run build` | **PASS** |
| Focused portable journal format tests | **3 PASS / 0 FAIL** |
| Focused Session history/model/config/summary tests | **20 PASS / 0 FAIL** |
| Attachment trial's tests (trial reverted) | **25 PASS / 0 FAIL** (not acceptance proof) |
| Direct semantic owner multiset / naming / blockers | **119→116, added 0; 0→0 naming; 53→53 blockers** |
| Full strict owner cross-check | **236→233, 0 new findings** |
| Main package `npm test` | **135 PASS, 16 FAIL, 7 errors** among 151 tests / 38 files |
| Internal dispatcher `node --test tests/*.test.mjs` | **36 PASS, 9 FAIL** among 45 tests |
| `git diff --check -- package/chat-workspace` | **PASS** |

The full-suite failures **must not be reported as PASS or automatically attributed to this change**. Main package failures are in Host models invocation (`emit is not a function`), intervention proof row fields (`sendId`/`timestampMs` mismatches), pause-session native proof timeouts, stale terminal batch expectations, tool-status UI fixture (`retry` appears in addition to `cancel`, `summary`), Node TS database worker timeout, and seven errors including missing UI renderer paths `../src/presentation/tools/terminal/render_terminal.js` and `../src/presentation/chat_container/render_tool_row.js`. Dispatcher failures are in native resource snapshot tests, TerminalRun/TerminalWrite stream/batch correlation and a public Session-config fixture. These failure paths are **outside the two modified implementation clusters**, but no isolated baseline run proving every failure pre-existing was performed, so they are reported as unresolved full-suite failures rather than certified pre-existing defects. The targeted tests of both kept clusters passed.

No generated **source** or vendor artifacts were added to the commit/worktree intentionally; `npm run build` only generated the existing ignored internal dispatcher `dist` output required to test its published JS codec import. No native executable path, Session/SQLite/DB runtime identity, Desktop/TUI consumer API, packed SDK export, native error schema, typecheck/test assertions, active UI scroll/typography or Linux-specific behavior was altered. Existing dirty source edits were not reset or staged.

## BLOCKED_RISK — residual owner edges (116)

- **Desktop protocol and error contracts:** many backend and UI leaves still import `src/protocol.public.ts` runtime `error`, `object`, `isRenderItem` and the canonical `@hh/error-contract` six-field normalizer. Cloning these implementations inside arbitrary leaves, manufacturing an alias or changing the shared error envelope would add strict cross-package violations or split authority. Avoided.
- **Stateful file locking, catalog, Session and SQLite:** `backend/access.ts`, `catalog.ts`, `file_lock.ts`, internal Session/public runtime, `host.public.ts` and support Public controllers coordinate native file locks, registered sessions, model catalog revisions and ordered DB writes. Direct Public/leaf imports in these paths require a broader owner-composition refactor with native executable and error roundtrips, not a superficial suffix change.
- **Terminal framing and Message Hub:** `backend/terminal.ts` still imports both a native Hub implementation and `terminal_reply_frames.ts`; moving its framing to a Shared Leaf would also pull in the Public error validator and risks a new strict finding. Tool IDs, multipart receipt correlation, timeout and cancellation were untouched.
- **Display projection/history controls and paging:** `backend/display_projection.ts` depends on history retry/cancel/summary projection and the published `@hh/tool-status` DSL; `paging.ts` and RAM row workers use published timeline/renderer types. Extracting UI-facing or cursor-lifecycle functions would touch active scroll/typography and risk the terminal/retry display contract.
- **UI transport and presentation Public boundaries:** `src/ui/transport.ts` imports `host_adapter.ts` and native renderer contracts; `state.ts` imports `presentation.ts` and UI SDK/Public navigation. Fixing by deleting original module paths or copying DOM bridge callbacks would change source identity and renderer lifecycle. Deliberately deferred while UI work is active.
- **Other direct Public→Public and facades:** runtime/plugin ownership (`src/runtime.public.ts`), setup/public host composition, embedded language and MCP protocol exports require coordinated API/contract updates; no checker suppression, fake import wrapper or role rename was used.

**Worker 3 handoff:** retain only the proven two clusters (**119→116, 0 direct/strict new**). The asset-store trial was fully reverted. Full package suites remain red for the exact observed failures above. Prime owns final global gate assessment and other worker scopes.
