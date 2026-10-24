# Desktop history pagination — 2026-10-19

## Cause

Plugin Service serialized an entire API result into one Message Hub frame.
Desktop used `read_all` when creating/rebuilding its display index; subsequent
delta reads limited event count, but not serialized bytes. A large conversation
or a batch of large tool/command events could exceed the existing 16 MiB limit.
The previous error did not identify the capability/API or response size.

Read-only inspection found a conversation with 1,719 events and approximately
65.9 MB of stored JSON, including 44.4 MB in `command_finished` events. This is
metadata evidence of the large-history case, not a claim that the old log named
the failed API. A generated 28 MiB history reproduces the same `read_all` failure
through the actual native Hub; the regression now verifies that API identity and
serialized response size are available in the error.

## Ownership and contract

- Host owns display projection and its ordered checkpoint. It initializes only
  the derived cache/checkpoint, then consumes `read_display_cache_delta` pages.
  Initial recovery no longer calls `read_all`.
- Database owns page production. `read_event_page`, `read_display_cache_delta`
  and `read_display_cache_page` respect both the caller's maximum count and a
  6 MiB serialized-item page target. One indivisible record may occupy a page
  up to 12 MiB; a larger record returns an explicit `payload_too_large` HHError.
  Content is never truncated. SQL queries retain their count bounds; the byte
  budget limits the returned page, not an overall process-memory guarantee.
- Older/Newer flags are computed from the retained page boundaries, so a short
  byte-limited page does not incorrectly signal the end of history.
- Existing atomic `apply_display_cache_delta` commits row/tool updates and the
  consumed source position. A failure between pages resumes from the last
  committed position; an uncommitted page is read again without duplicate rows.
- Raw event history and DB schema are unchanged. Only derived display cache
  data is rebuilt. Database package/manifest are 2.2.0. Hub's 16 MiB frame cap,
  Plugin Service RPC version and public response shapes are unchanged.
- Plugin Service delivery errors now include RPC ID, capability, API name and
  attempted serialized response size. The original error is kept in `causes[]`.
  Request/history contents are not copied into these diagnostics.

## Git boundary

GitHub's plugin owns repository reads, Git execution, watchers and its private
renderer data server. Host only opens/closes the instance and mounts its URL.
Both Desktop IPC and backend reject `panel_call` for a `github` instance before
calling the plugin. Other panel providers retain their existing API behavior.
Tests cover both the denied Git data relay and an unaffected custom panel.

## Verification

- Real Plugin Hub regression: 28 MiB generated history reproduces the old
  oversized response; new recovery reads bounded pages and commits all 15 events.
- Injected failure before the second page commit: checkpoint remains at 2;
  reopening completes exactly positions 1–15, with no committed event skipped
  or duplicated. A subsequent reopen reads no historical suffix again.
- Database pagination regression: 21 MiB of rows/raw events, Older/Newer
  traversal, full ordering, no duplicate/missing rows and responses below 16 MiB.
- Existing projection, indexed paging and Send/lock/stream regressions passed.
- Real Electron MCP test now clicks the original rail icon in `hh-desktop:`,
  checks the actual hit target and layout, and returns Home with the same chat
  DOM. It does not use the web demo route or the former extra sidebar button.

Key implementation files:
`lib/conversation-store/src/store.ts`, `package/chat-workspace/src/backend/host.public.ts`,
`package/plugin/src/service/main.ts`, `host/desktop/src/main.ts`.
Tests: `plugins/chat-workspace/test/history-page-size.test.ts`,
`lib/conversation-store/tests/display-page-bytes.test.mjs`,
`host/desktop/test/panel-repository.test.ts`, `host/desktop/test/electron_mcp.ts`.

Final checks on this change:

- `verify:quick`: 7/7 passed; `verify:semantic`: 18/18 passed.
- Database suite: 53/53; relevant Desktop regressions: 7/7; UI suite: 173/173.
- GitHub suite: 33/33 after isolating Git discovery to the test TEMP root.
  TEMP is on D: inside this repository because C: was full; without the per-test
  `GIT_CEILING_DIRECTORIES` setting, its non-Git fixture sees the parent repo.
  No repository configuration or production Git behavior was changed for this.
- Strict scoped type-aware lint for the new history regression/Plugin Service
  diagnostics passed. Desktop/UI build and actual MCP rail Electron smoke passed.
- Full Desktop typecheck still reports two pre-existing test typing issues in
  `display-projection.test.ts:151` and `indexed-paging.test.ts:27`. The pagination
  implementation and Database/Plugin typechecks passed; those tests were not
  loosened to manufacture a clean result.

Reopen Desktop to load the rebuilt application/backend. No running user-owned
application or Session was killed or reloaded by this change.

## Follow-up: one oversized control event

The first pagination fix handled aggregate pages, but still rejected a single
control event above 12 MiB. Read-only inspection with the same Bun serializer
identified `session_runtime.command_finished` / `command=close` records above
20 MiB. They contain a duplicate history in `data.result`; the display projector
does not render or use that payload. Raising the Hub cap is not necessary.

Database 2.2.0 adds optional `payload_types` to `read_display_cache_delta`:

- The caller supplies literal event types requiring full payloads. Database
  treats them as bound SQL values, with no hardcoded Session/UI event knowledge.
- All event metadata, positions and references are returned in source order.
  For unselected types, SELECT returns `data=null` and omits root error/result
  payloads before deserialization and byte-budget checks. No source row is
  updated, removed or truncated. The checkpoint still consumes every event.
- Omission retains the previous complete-payload behavior. An empty array means
  metadata only. Inputs are bounded and validated; response shapes/Hub/RPC
  protocol versions are unchanged. The Database API/manifest/type declarations
  were updated together.
- Host owns `displayPayloadTypes`: message/thinking/summary/cancel types plus
  tool snapshot/result types from the public tool DSL. Chat/tool payloads stay
  complete, including dynamic MCP tools. Git remains on its plugin-owned channel.
- The guard still applies to a genuinely oversized selected display payload;
  errors now identify its row/type/source in addition to byte size. This fix
  resolves the oversized close-control record rather than silently discarding
  rendered content.

Regression coverage includes a 24 MiB close payload retained exactly in raw
DB reads, a complete-payload request that correctly rejects its size, and a
projected request that returns both the close metadata and the following user
message below the frame cap. The native Hub test now restores over 52 MiB of
source payload across all 16 positions, including the 24 MiB close record and
a failure/resume between pages. A test verifies custom tool DSL event types
are included automatically in the Host payload policy.

Follow-up verification: `verify:quick` 7/7, `verify:semantic` 18/18,
Database tests 54/54 and the six relevant Host regressions passed. Strict
scoped lint and Database typecheck passed; Desktop was rebuilt. Full Desktop
typecheck retains the same two existing test issues (the projection test is
now at line 163 after adding coverage; indexed-paging remains line 27).
