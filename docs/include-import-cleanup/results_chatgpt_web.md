# Include/import-only cleanup — ChatGPT Web owner

**Disposition: COMPLETE; two independent substantive source-ownership groups retained.**

- Owned scope: `plugins/chatgpt-web/**` and `docs/include-import-cleanup/results_chatgpt_web.md`.
- Immutable narrow baseline: `.verify-audit/include-import-only-baseline-20261107.json`, `profile: file-role-include-import`. Owner baseline **39 literal direct SOURCE_ROLE_BOUNDARY diagnostics**.
- Final live narrow owner count: **33**; **six old direct signatures removed, zero new direct signatures**.
- Strict whole-repository source gate is NOT claimed green, and this narrower run remains FAIL because of other genuine issues. The requested gate does **not** include inferred C++ function/symbol references, indirect projected edges or speculative call relationships; no such finding was counted or used.
- No changes to the gate, checker, reference baseline, test expectations, manifest, installed extension identity, vendor files, typography, scrolling/paging, CSS or Linux paths. Existing vast dirty worktree remains untouched outside the explicit changes listed below.

## Retained group 1: the plugin singleton belongs to its actual Public factory

**Paths changed:**

1. `plugins/chatgpt-web/src/plugin.public.ts`: moved the original `createPlugin()` singleton creation into the same Public owner that defines and composes the plugin factory; exports the original stable name `plugin`.
2. `plugins/chatgpt-web/src/index.ts`: facade now directly re-exports `plugin` from that Public owner rather than importing the Public implementation and secretly constructing a second role's runtime state.

This is an actual **state/lifecycle ownership correction**, not a role rename, a duplicate factory or an alias hiding a leaf dependency: one Public module both defines the factory and owns its default instance. The manifest continues to load the same original `src/index.ts` entrypoint, which still exports exactly `plugin` with the same `invoke` API. All existing consumers keep importing `src/index.ts`. An independent runtime assertion confirmed `index.plugin === plugin.public.plugin`, whereas `createPlugin()` still creates another independent instance. No provider startup, credential, HTTP listener or native Session side effect occurs during `createPlugin()` instantiation; its existing factory starts external services only when invoked.

**Direct diagnostic removed (1):** `SOURCE_ROLE_BOUNDARY`, `plugins/chatgpt-web/src/index.ts` → `plugins/chatgpt-web/src/plugin.public.ts`, specifier `./plugin.public.ts`, kind `import`. The new `re-export` is the explicitly permitted Public facade edge, **not a new violation**.

**Group 1 validation:** `npm run typecheck` PASS; `npm run build` PASS (54 bundled runtime modules); focused `node --test tests/plugin-owner.test.ts tests/error-boundary.test.ts tests/source-owner-contracts.test.ts` **10/10 PASS**; whole `npm test` **257 PASS / 1 FAIL**, the unchanged `capability-map.test.ts` fixture described below. Narrow audit **39→38, removed 1, added 0**.

## Retained group 2: read-only DPAPI credential preflight separated from credential provisioning

**Added:** `plugins/chatgpt-web/src/credential-read.shared_leaf.ts`. It now owns the actual original Windows `dpapi(mode,value)` implementation and the original read/decrypt/key-validation operation, exposed as `readProxyKeyFromHome(home)`. The pure-to-consumer dependency primitive imports only `node:child_process`, `node:fs` and `node:path`. The key's trusted storage home is an **explicit input**, not a duplicated home configuration or independently chosen credential. Existing `DEFAULT_HOME` remains owned by `src/config.shared_leaf.ts`, shared by consumers.

The reason for the shared owner is concrete: independently started COS Responses, MCP stdio, setup-panel/connection preflight and optional real-transport smoke entrypoints require the **same read-only decrypt/validation** but do not own credential creation, Harness credential installation, native credential writes, or provisioning errors. Putting the shared operation behind one of those leaf implementation files caused multiple forbidden leaf→leaf source dependencies. Copying the DPAPI script separately would risk diverging validation, Windows UserScope, buffer-clearing and error messages. No network, state cache, token mutation or key material is introduced in the shared primitive.

**Updated original owner:** `plugins/chatgpt-web/src/credential.ts` retains the same public `readProxyKey(home = DEFAULT_HOME)`, `dpapi`, `writeProxyKey` and `setupCredential` exports. Its read function now delegates to the same read-only implementation. `dpapi` is re-exported as the **identical function object**, not copied. The original DPAPI encryption path used by `writeProxyKey` also uses that function. The native `putHarnessCredential`/write state, atomic temp-file rename, secret signature, executable lookup and sequencing are unchanged.

**Updated read-only consumers** (only their source imports, trusted default-home pass-through and call expressions; no protocol logic or public function signatures changed):

1. `plugins/chatgpt-web/src/cos-responses.ts`
2. `plugins/chatgpt-web/src/mcp-stdio.ts`
3. `plugins/chatgpt-web/src/setup-panel.ts`
4. `plugins/chatgpt-web/src/setup-connection.ts`
5. `plugins/chatgpt-web/scripts/smoke-engine.ts`
6. `plugins/chatgpt-web/scripts/smoke-owned-live.ts`

In `setup-connection.ts`, the **real provisioning dependency** on `credential.ts` deliberately remains for `setupCredential()`; the checker therefore correctly preserves that original role diagnostic. No attempt was made to game the count by making that setup operation a dummy type or copying the provisioning workflow. In `setup-panel.ts`, `testProvider` still supports the original injected `readKey` callback override; its default reads the exact same key at `DEFAULT_HOME`.

**Direct diagnostics removed (5):** all `SOURCE_ROLE_BOUNDARY` / `import`, for the concrete old source `src/credential.ts`:

| Importer | Original literal specifier |
| --- | --- |
| `plugins/chatgpt-web/scripts/smoke-engine.ts` | `../src/credential.ts` |
| `plugins/chatgpt-web/scripts/smoke-owned-live.ts` | `../src/credential.ts` |
| `plugins/chatgpt-web/src/cos-responses.ts` | `./credential.ts` |
| `plugins/chatgpt-web/src/mcp-stdio.ts` | `./credential.ts` |
| `plugins/chatgpt-web/src/setup-panel.ts` | `./credential.ts` |

No new direct role signatures. The new module is a justified implementation primitive, not a suffix-only role rename: it **contains the physically moved original DPAPI/decrypt/read logic**, has no dependency on other local leaf/Public/shared files and has no capability to change credentials.

**Group 2 validation:** `npm run typecheck` PASS; `npm run build` PASS (55 runtime modules including the new owner); focused suite covering Control, normal tool, gateway, COS Responses, setup connection, legacy Control, status worker and MCP relay **121/121 PASS**. Direct runtime assertions **PASS** for `credential.dpapi === credential-read.dpapi`, `readProxyKey(DEFAULT_HOME) === readProxyKeyFromHome(DEFAULT_HOME)`, and non-existent explicit home yielding `null`. Whole `npm test` **257 PASS / 1 FAIL** with the identical baseline fixture discrepancy. Narrow audit **38→33, removed 5, added 0**.

## Exact immutable direct-signature comparison

Read the checker implementation `.verify-audit/run-include-import-only.mjs` without modifying it. Ran `node .verify-audit/run-include-import-only.mjs` after each group, then compared owner `directDiagnostics` from its generated readout to the immutable baseline by **multiset** signature
`[rule,file,data.target,data.specifier,data.kind,data.reason]`.

| Category | Baseline | Final | Delta |
| --- | ---: | ---: | ---: |
| Git owner ChatGPT Web literal direct role findings | **39** | **33** | **−6** |
| Baseline signatures removed | — | **6** | |
| New direct signatures | — | **0** | |

All six removed signatures are the single `index.ts → plugin.public.ts` improper facade import and the five credential readers shown above. The gate's overall repository status remains **FAIL**; every residual issue remains present. This comparison deliberately does not count C++ lexical symbol references, pseudo-cycles built from symbol references, inferred function calls or strict-gate-only additional categories. A passing local direct-delta comparison is **not** a claim of full source correctness.

## Additional verification and test limitations

- `npm run typecheck` **PASS** after each group.
- `npm run build` **PASS** after each group. The existing Chrome extension entrypoints were built, not rewritten. Runtime count increased from 54 to 55 solely because the new credential-read primitive has its own module.
- `npm run check:source` **PASS**: all Plugin source remains the installed TypeScript-only ESM profile.
- Focused tests: group 1 **10/10 PASS**; group 2 **121/121 PASS**. Credential/key equality and Public singleton identity assertions also PASS.
- Full package suite after each group: **258 tests, 257 PASS, 1 FAIL**. The failure is the **pre-existing** `tests/capability-map.test.ts` assertion listing eight `models.register` capability names, whereas the untouched `plugin.json` now contains the extra operation `uninstall`. This is the exact failure recorded in Batch 10/13 and before this cleanup; no manifest or test assertion was changed to force a green build.
- `git diff --check -- plugins/chatgpt-web`: **PASS**. Existing tracked/untracked TypeScript source migration and huge dirty tree were preserved; the baseline is a source-audit snapshot, not a clean Git HEAD. No independent authenticated live Chrome/Tunnel/COS send was claimed, and the opt-in real-account smoke scripts were not executed (only built and typechecked).
- **SKIPPED_LINUX**: Windows DPAPI behavior and existing non-Windows failure handling retained byte-for-byte; no Linux-specific source or tests were altered.

## BLOCKED_RISK and intentionally retained source boundaries

- **33 remaining direct role findings** are real under the named-file gate. `setup-panel.ts` has three dynamic `import("./setup-connection.ts")` operations, and `setup-connection.ts` retains real tunnel, native secret/provisioning and engine-install dependencies. Replacing these with weak global callbacks or duplicating operations would risk the ordered worker lifecycle, tunnel connection, DPAPI key persistence and explicit setup statuses.
- CLI executable paths `src/cli.ts`, `src/cos-cli.ts`, `src/owned-cli.ts`, `src/setup-cli.ts` and setup worker source entrypoints are stable launch contracts. Their direct Public/leaf composition cannot safely be removed by renaming a file, deleting a compatibility entry or inserting a pure pass-through alias.
- `src/cos-responses.ts`, `src/cos-session.ts`, `src/gateway.ts` and `src/mcp-stdio.ts` still import other implementing leaf operations for COS session routing, native tool barriers, account/Control authority, HTTP relay or tool dispatch. Their present order and durability are essential for correct SSE, MCP and WS tool execution; these were deliberately not split without actual provider/live transport proof.
- `src/owned-cli.public.ts → src/owned-mcp-http.public.ts` is still a Public→Public edge, but `createOwnedMcpHttp` owns a live HTTP server, SSE subscriptions, catalog watches, normal tool execution and Session relay. Decomposing it merely to satisfy the gate could change actual listener/heartbeat/shutdown behavior or duplicate the tool dispatch contract; left unchanged.
- `src/panel/embedded.ts → package/desktop_protocol/src/plugin_language.public.ts` imports the real shared DOM/localization implementation. Cloning it locally or aliasing foreign Public under a deceptive role would break language observers and plugin identity; requires a coordinated published ownership change.
- The remaining source-to-worker and compatibility facade edges have existing launch paths, cancellation and error behavior; no source renames, hidden `require`, generated facade copies, different runtime package paths or checker exclusions were introduced. No test, CSS, DOM, typography, scroll, extension vendor, browser cookie, auth/account, provider or six-field HHError implementation was modified.

**Handoff for prime:** this owner's narrow literal include/import gate moved **39→33 (−6), with 0 added direct signatures**. Two independent safe implementation/ownership changes retained; full tests retain their documented 1 pre-existing assertion failure. Prime owns global gate, other owners and final whole-repository acceptance.
