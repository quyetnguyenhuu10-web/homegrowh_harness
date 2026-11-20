# SendMessage / ListConversations

## Ownership and behavior

Both tools belong to the standard group. The Session binds the sender and input
identity; arguments cannot select a sender or repository. Chat Workspace composes
its existing queue, confirmation and normal Send entry points. Electron Host does
not own conversation policy.

`SendMessage` accepts `text` and exactly one of `conversationId` or
`conversationIds` (1–64 unique IDs). Existing targets must belong to the sender's
repository. A missing safe ID is created there; `new` creates a generated ID.
New targets inherit **both model ID and reasoning effort from the calling Send's
snapshot**, not a later UI choice or a later `model_active.json` write. The
selection is saved on the target before its first normal Send. Existing targets
retain their own model/reasoning. Filesystem/network/loopback permissions are not
copied from the sender. Models without reasoning do not gain a reasoning setting.

An accepting active native Session receives an automatic intervention. An idle
target uses normal Send with saved settings. Starting/finishing targets use the
existing queue and next-Send lifecycle; no mailbox or scheduler is introduced.
A receipt proves admission, not that the destination read, processed or replied.
Multi-target `deliveries` preserve each target's receipt or six-field error;
a failure never rolls back another target's delivery.

Every user message created by SendMessage is prefixed once, before admission:

```text
id hội thoại: <verified sending conversation ID>
role: agent

<original text>
```

The backend derives this source from the owning Session; no sender/role argument
is accepted. Both automatic interventions and normal/EOF-next Sends use this same
text, so the recipient's bubble, stored user history and model input retain it.
The provider role remains `user`; `role: agent` is an origin label, not authority
or an additional provider role. Ordinary user-entered messages are unchanged.
The 65536-byte UTF-8 limit includes the source header and is checked before target
creation; no text is silently truncated.

`ListConversations({})` returns `{currentConversationId, conversations}`. The list
contains `{id,title,status}` for **all existing conversations in the calling
agent's project**, including the caller's own row; `currentConversationId` points
to that row. Other projects are excluded. The selected UI tab and application
startup workspace never override the calling conversation's repository. UI marks
the caller's row `Hội thoại đang gọi`. The generic native model-text projection
preserves currentConversationId alongside the list without a new provider role
or wire opcode. Status is a Session/activity snapshot, not a UI/tab state or
delivery guarantee.

## UI

The Tool Status DSL projects both direct calls and Execute child events. The
React SDK dispatches the resulting payload to the conversation tool presenters:

- Both tools use the `bots` SVG icon (two Lucide Bot glyphs).
- SendMessage running: `Đang gửi tin nhắn cho hội thoại <id>`.
- SendMessage success: `Đã gửi tin nhắn cho hội thoại <id>` and a chevron.
  Expansion shows escaped message text in a bubble; another click collapses it.
- Partial delivery shows the successful count and each target/error separately.
  Single-target and all-target failures never claim `Đã gửi`.
- ListConversations expands a table with ID, Tiêu đề, Trạng thái and statuses
  `Đang có phiên` / `Rảnh`.

## Artifact boundary / stale application diagnosis

The source renderer alone is insufficient. The application consumes **packed
artifacts** from its own node_modules, not source aliases/junctions:

1. Build `lib/tool-status` and `package/chat-ui-react`.
2. Pack/install those artifacts in their declared consumers, including the
   dispatcher/composition and plugin. Rules are exported as
   `@hh/tool-status/tool_status.json` from `dist/tool_status.json`.
3. Build the plugin backend and desktop UI.

The missing-UI diagnosis found that installed Tool Status rules omitted both
names, and the plugin's installed React SDK omitted both renderer cases. These
artifacts were refreshed and both application bundles rebuilt. The published
desktop runtime imports its current content-hashed container chunk, containing
both presenters; its stylesheet contains the bubble and table selectors. Old
hashed chunks are intentionally retained for already-open renderers.

An already-running backend/renderer still owns its loaded modules and parser.
Publishing files does not hot-replace those objects. Reload/restart the relevant
runtime **after active Sessions finish**; do not terminate a Session merely to
refresh tool UI. The explicit full developer install is `npm run chat:install`,
then `npm run chat:build`; focused updates may install the individual real
npm-pack artifacts without a broad dependency reinstall.

## Verification snapshot

Logs: `.verify-audit/send-message/` (ui-* and inherit-*).

- Installed React SDK DOM tests: 5/5, 27 assertions. Running/done, robot SVG,
  disclosure open/close, escaped multiline bubble, failures, partial deliveries,
  all-target failure and List table/statuses.
- Tool Status direct/Execute/result projection tests: 6/6.
- Existing icon/public primitive tests: 4/4.
- Plugin UI + backend typechecks, SDK/Tool Status builds and application backend
  + desktop builds succeeded.
- Whole Tool Status suite: 44/45. The existing offline isolation test rejects a
  temporary fixture inside the repository in this environment; no bypass added.
- Model/reasoning inheritance and trusted-source integration tests were added.
  All four tests fail during shutdown at the existing journal hard-link `EPERM`
  (`publish_session_journal`). Body and cleanup errors are preserved separately;
  no checkpoint is skipped and these tests are **not** reported as passing.
- Source comparison, ignoring line shifts: 1063 -> 1063, zero new/removed
  diagnostics. This is the current session snapshot, not an edited baseline.
- Quick gate: 16/16. Type-aware lint: the same four existing CLI/Session
  Runtime diagnostics, none in this change. Combined installed conversation UI
  and existing read-tool regression tests: 8/8, 61 assertions.
- Full semantic verification was started (`ui-semantic-final.log`); see its
  final summary before claiming a whole-project pass.
- Source-header update (`source-tag-*` logs): formatting, UTF-8 boundary,
  existing queue/confirmation and EOF-next-Send tests: 15/15, 89 assertions.
  Composition typecheck, backend build and quick 16/16 succeeded. Source findings
  remain 1063 with zero new/removed diagnostics; lint retains the same four
  existing CLI/Session Runtime diagnostics. The full semantic run was started;
  its final status is separate from these focused passes.
- Caller/project-list update (`list-project-*` logs): Session tests 46/46,
  direct/Execute DSL tests 6/6, installed SDK DOM tests 6/6 (45 assertions),
  composition/plugin typechecks, SDK/rules/application builds and quick 16/16
  succeeded. Source comparison remains 1063 -> 1063 with no new/removed findings.
  The two-project Host test executes all 9 assertions (caller inclusion, existing
  idle chat, project isolation and UI-independent scope), but still fails at the
  existing durable-shutdown journal `EPERM`; not counted as passing. Full
  semantic/lint runs were launched; their final summaries are in the logs.
- Full native binary/end-to-end deployment is not proved by UI/DSL tests.
