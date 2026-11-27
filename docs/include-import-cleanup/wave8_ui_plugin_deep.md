# Wave 8 — UI/plugin deep ownership refactor (worker 2)

## Scope, immutable baselines, and attribution

Authorized ownership: `host/desktop/**`, `package/chat-ui-react/**`,
`package/chat-workspace/**`, `plugins/**`, optional root `bun.lock`, and
this report. The shared Windows worktree was already extensively dirty; no
foreign production source, checker, baseline, existing test expectations, CSS,
scroll/spinner style, IPC protocol, Session/lease/cache logic, or module role
name was changed by this worker.

Wave 8 immutable baselines:

- `.verify-audit/wave8-start-narrow.json`: **260** literal direct findings,
  **26** C++ header/pair records, **247** resolution blockers, **1** literal cycle.
- `.verify-audit/wave8-start-strict.json`: **1,073** complete strict diagnostics.

**Only two original Host direct findings are attributable to this worker.**
Other workers made disjoint concurrent source changes while audits were run;
the aggregate whole-repo reduction is **not** our individual score.

## Retained deep ownership change: Host composes independent Tab and Notice owners

The original `host/renderer/src/extension_workspace.owner.ts` was a stateful
Workspace owner but imported and constructed two **different owners** directly:
`extension_notifications.owner.ts` and `extension_tabs.owner.ts`.
This caused two real `SOURCE_ROLE_BOUNDARY` owner→owner edges. The deeper
refactor moves the **dependency composition** to the actual Host Public
entrypoint, rather than renaming roles or adding a facade:

1. `desktop_preload.public.ts` imports the actual unchanged
   `createExtensionNotifications`, `createExtensionTabs`, and
   `EXTENSION_STORE_ID` from their canonical owner modules. It passes them as
   explicitly typed factory/value ports to `createExtensionWorkspace`.
2. `extension_workspace.owner.ts` imports only its neutral
   `extension_workspace.contract.ts` port descriptions and calls those
   injected owners, at the **exact original positions in Workspace creation**.
   Notifications still create their stack immediately after the content root
   lookup; tab state still initializes after the catalog, rail, event callback
   and page closure setup. Neither asynchronous operation nor ordering was
   moved across an `await`. The original module factory implementations are
   not copied, wrapped with a second state authority or replaced.
3. The store identity is the original exported `EXTENSION_STORE_ID` value
   supplied by Public, preserving store-tab selection. The original
   notifications and tabs still own their own event listeners, DOM nodes,
   timings, page IDs, document metadata, retention policy, and `dispose()`.
   Workspace still performs `tabs.dispose()` then `notices.dispose()`.
4. `extension_workspace.contract.ts` contains structural, **type-only**
   callback/port descriptions. Page command fields there describe only the
   narrow structural Host port; no wire validator or duplicate error policy
   was implemented, and Desktop Protocol remains authoritative for messages.

Source-pinned Electron fixtures
`extension-switch.browser.cjs`,
`extension-retained-lifecycle.browser.cjs`,
`extension-conversation-reuse.browser.cjs`,
`extension-tab-lifecycle.browser.cjs`, and
`overview-panel.browser.cjs` continue to bundle the **same**
`extension_workspace.owner.ts` path. Their bundle/bootstrap now injects the
**same actual** two owner factories and store ID instead of depending on
Workspace's forbidden private imports. Test business actions, assertions,
simulated input, response scheduling, browser DOM, and underlying production
behavior were not altered.

The typed ports are required for the private Workspace owner; Public owns their
provision. The earlier implicit constructor API was not falsely preserved by
a fallback import, globals, runtime require, alias, duplicate factory, or
hidden transitive dependence.

**Exact retained removal:** 2 pre-existing narrow
`SOURCE_ROLE_BOUNDARY` signatures, both from
`host/renderer/src/extension_workspace.owner.ts` to
`extension_notifications.owner.ts` and `extension_tabs.owner.ts`.
There is **zero new strict indirect or direct diagnostic** from Host.

## Audits and whole-repo checkpoint

After the source change, a full-counted `[rule,file,full data]` multiset
comparison with both immutable Wave 8 baselines (including multiplicity)
returned:

| Gate | Wave 8 start | Final observed shared-tree checkpoint | NEW exact records |
| --- | ---: | ---: | ---: |
| Narrow literal direct imports/includes | 260 | **253** | **0** |
| Broad strict all source diagnostics | 1,073 | **1,066** | **0** |
| C++ header/pair records | 26 | **26** | **0** |
| Narrow parse/resolution blockers | 247 | **247** | **0** |
| Literal cycles | 1 | **1**, same `lib/sandbox` Linux cycle | **0** |

Host's frozen direct subtotal is **20 → 14** at the final shared-tree
checkpoint. **Two** were authored by this worker; the other **four** changed
independently during the concurrent run and are not claimed here. The direct
gate and strict checker still exit nonzero because older diagnostics remain,
not because the frozen gate was broken. An intermediate strict scan temporarily
found 7 **foreign** `CPP_UNDECLARED_SOURCE_REFERENCE` records under
`package/sessions_v2` during another worker's refactor; prime was notified.
The final global exact scan returned **0 NEW** after those were resolved.

## Concrete test/build verification and existing failures

- `npm --prefix host/desktop run typecheck`: **PASS** with required typed
  owner factory ports and unchanged Host API results.
- `npm --prefix host/desktop run build:js`: **PASS**. Includes builds for
  Plugin, Session Runtime V2, Conversation Store, Tools, Browser, GitHub,
  Open File, Codex Gateway, Chat UI React SDK and the Electron Node/renderer
  runtime. Native MSVC build is not claimed by this worker.
- `npm run verify:quick`: **16/16 PASS**, with **28/28** guardrail tests
  including ownership/source, syntax, plugin, and SDK isolation checks.
- `node host/desktop/test/extension-switch.browser.cjs`: **PASS**. Clear
  and open proceed concurrently; original cover/panel identity survives
  and transfers only after the expected clear acknowledgement.
- `node host/desktop/test/extension-retained-lifecycle.browser.cjs`:
  **PASS**. 21 A/B switches and 10 hide/reopen cycles keep mounted views;
  no catalog flash or forced remount.
- `node host/desktop/test/overview-panel.browser.cjs --dom-only`:
  **PASS**. The full Chromium `overview-panel.browser.cjs` also **PASS**,
  preserving scroll, panel displacement, icon, lifecycle, and stale callbacks.
- Focused Bun Host tabs/notifications/boundary/search tests: tab navigation,
  page identity/retention, notification lifetime and owner behavior passed,
  but **one pre-existing stylesheet assertion FAILED**, because
  `extension_tabs.css` currently contains `#171717` while the assertion
  expects that literal to be absent. No CSS was touched by this worker.
- `extension-tab-lifecycle.browser.cjs`: **FAIL**, pre-existing test
  fixture supplies a `contributions` object without the currently required
  `ownsView` function. This is the same missing-method failure documented
  before Wave 8; the fixture was not weakened.
- `extension-conversation-reuse.browser.cjs`: **FAIL** at the catalog
  readiness assertion. The fixture defines only **two** list entries yet
  expects exactly **three** `.host-contributed-action` nodes. This source
  fixture was also documented as failing in earlier wave reports (with a
  different later settle checkpoint). The test was left meaningful; its
  assertion/input count was not adjusted to manufacture success.
- Scoped `git diff --check`: **PASS** (existing Windows CRLF warnings only).

## Other inspected paths and why no fabricated reductions were retained

The expanded assignment included React SDK, package Chat Workspace, GitHub,
Open File, Codex Gateway and all remaining plugins. Their prior owner sweeps
already documented direct, source-pinned compatibility paths and genuine
component/callback/terminal/error state dependencies. In this Wave 8 turn,
the newly allowed deep Host factory composition was the verified safe cluster.
The remaining potential rewrites (public-to-public React component composition,
GitHub error queue shared state, TUI terminal buffer facade and Chat Workspace
native lock/protocol dependency injection) would require additional verified
contract and source-pinned consumer migrations. They were **not** attempted or
credited after prime requested closure of the tested Host cluster. No
out-of-scope file or test/checker/baseline metadata was edited to mask debt.

**Worker result: 2 original direct findings removed, 0 new full-data narrow
or strict findings at final global checkpoint, all retained production changes
typed and built.** All known non-green historical fixtures are stated above.
