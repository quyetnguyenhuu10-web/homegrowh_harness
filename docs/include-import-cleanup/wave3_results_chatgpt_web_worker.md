# Wave 3 — ChatGPT Web (worker 6; disjoint continuation)

**Result: two substantive, independently checked owner changes retained; THREE worker-owned literal dependency findings removed; zero new owner witnesses.** This report describes only work owned by worker 6 during the separate ChatGPT Web Wave 3 turn; it does **not** claim the earlier one-edge fix performed concurrently by prime as worker work.

## Scope and immutable starting point

- **Allowed source:** `plugins/chatgpt-web/**` except **frozen** `src/setup-panel.ts` and removed `src/platform-open.ts`; only this Markdown report additionally owned. Both frozen paths were left untouched. No checker, immutable baseline, tests, expected assertions, other owner source, CSS, active DOM/browser code or Linux changes.
- Immutable literal gate `.verify-audit/include-import-only-baseline-20261107-wave3.json`: root **524** direct / **47** pair / **3** cycles / **252** blockers, original `plugins/chatgpt-web/**` owner **33 direct**. Immutable broader `.verify-audit/include-import-strict-baseline-20261107-wave3.json`: root **1469**, original owner **51 strict**.
- Prime independently fixed the frozen `setup-panel.ts → platform-open.ts` dependency during this worker's turn. Consequently one removed original direct/strict signature is **prime's**, not worker 6's.
- Before and after each source group, ran `node .verify-audit/run-include-import-only.mjs` and the strict `node scripts/architecture/check_source_boundaries.mjs --language all --format json --max-diagnostics 0`; compared **exact multisets** keyed by `[rule,file,data.target,data.specifier,data.kind,data.reason]`, not by line numbers, and checked each new owner signature independently. Full strict data and root concurrency were also checked.

## Retained group 1 — injected Control authority belongs to Public COS CLI

**Worker-edited sources:**

1. `plugins/chatgpt-web/src/cos-session.ts`.
2. `plugins/chatgpt-web/src/cos-cli.public.ts`.

The actual COS receipt-confirmation operation `waitForCosDelivery` used to import and silently choose the live `steroidsControl` singleton inside a private leaf. The implementation now requires the caller's explicit Control transport (`cos` option) and validates that it exposes `transportStatus`. The only actual production caller, `runCosCli` in `cos-cli.public.ts`, now supplies the same existing `steroidsControl` instance explicitly when the `--cos-input-id` option is used. The control singleton itself, authenticated API, receipt validation, bounded queue rejection, poll/abort ordering, confirmed session ID regex and all error handling inside the loop remain unchanged.

The original `cos-session.ts` module path and function name remain; every existing focused test injects its own fake `cos` and does not depend on the former hidden default. This is **real authority ownership**: the operation responsible for selecting the transport (Public CLI) now passes it to the independent receipt validator rather than the validator importing another leaf's runtime singleton. It is not a replacement facade or source-role rename.

**Removed one exact narrow `SOURCE_ROLE_BOUNDARY` import:** `src/cos-session.ts → src/steroids-control.ts` (`./steroids-control.ts`, kind `import`). No replacement private role edge; Public CLI → Control leaf is correctly composed. Narrow and strict owner both decrease one.

**Group 1 verification:** `npm run typecheck` **PASS**; focused COS Session / Responses / Control / public CLI identity tests **44/44 PASS**, including real local HTTP test gateway, receipt correlation, tool ordering and invalid CLI arguments; exact narrow owner no new and strict owner no new.

## Retained group 2 — the plugin's executable startup belongs to its Public owner

**Worker-edited sources:**

1. `plugins/chatgpt-web/src/cli.ts` (original executable path preserved).
2. `plugins/chatgpt-web/src/plugin.public.ts` (physically received the complete original executable startup/shutdown orchestration).
3. `plugins/chatgpt-web/src/index.ts` (original installed manifest facade now also publishes `runPluginCli`).

Previously the executable leaf `cli.ts` directly imported three runtime modules: its own plugin facade, the engine leaf and the source installer leaf. It then performed the lifecycle of the plugin-owned gateway directly. The entire original ~54-line flow was **moved, not copied**, into the plugin's actual Public owner as `runPluginCli()`: process flag reading, `createEngine().health()` preflight, verified upstream engine source and Bun runtime selection, child `spawn` with the same CLI argv/profile/cwd/environment/stdout/stderr handling, the existing 30×250 ms bounded readiness loop, SIGINT/SIGTERM registration, `plugin.invoke` start and stop, startup logging and exit code. It directly uses the **same Public-owned `plugin` singleton** already created by `plugin.public.ts`.

The original `src/cli.ts` remains an executable with its original Node launch path; it now imports `runPluginCli` through its already-used `src/index.ts` facade and awaits the Public operation. The facade still re-exports the same `plugin` object and therefore the installed manifest's plugin contract remains intact. The new function is a real, physically implemented Public lifecycle operation, not a wrapper over another private leaf or a renamed source. Source `cli.ts` no longer coordinates `engine.ts` or `prepare.ts` directly; `plugin.public.ts` is allowed to compose those original leaf operations.

**Removed two exact narrow `SOURCE_ROLE_BOUNDARY` imports:** `src/cli.ts → src/engine.ts` (`./engine.ts`), and `src/cli.ts → src/prepare.ts` (`./prepare.ts`), both `import`. The single old `cli.ts → index.ts` facade edge remains honestly counted; no new direct or strict owner edge was introduced.

**Group 2 verification:** `npm run typecheck` **PASS**; `npm run build` **PASS**, existing TypeScript runtime build 54 modules and Node/extension package; `npm run check:source` **PASS**; focused provider, gateway, plugin owner, source-owner, setup worker and COS session suite **21/21 PASS**; exact narrow and strict owner both decreased by two more, zero new. Original `src/cli.ts` is still exercised through its documented command-line interface by the source-owner test suite. No live browser/account sign-in or tunnel send was attempted.

## Exact diagnostics — frozen baseline versus final

| Category | Frozen owner | Checked owner | Delta | New owner |
| --- | ---: | ---: | ---: | ---: |
| Narrow direct includes/imports | **33** | **29** | **−4 total** | **0** |
| Narrow pairing/naming | **0** | **0** | 0 | **0** |
| Narrow parse/resolution blockers | **9** | **9** | 0 | **0** |
| Broad strict owner findings | **51** | **47** | **−4 total** | **0** |

The **four** total removed exact direct/strict role signatures consist of **three removed by worker 6** (listed in the two accepted groups) **plus one removed by prime** on the frozen `setup-panel.ts → platform-open.ts` import. Worker contribution to global user target 100: **three confirmed genuine findings, not four**. All other 29 direct owner findings remain real. The global strict/narrow gates remain failing on other original debt; concurrent workers change the root totals. Later narrow observations included root direct **524 → 455** and pair **47 → 26**, blockers **252 → 251**. Later strict root **1469 → 1367**, with three newly visible **foreign-owner** signatures from concurrent edits: `host/desktop/src/desktop_host.models.support_public.ts → package/desktop_protocol/src/protocol.contract.ts` and `host/desktop/src/desktop_host.system_ipc.support_public.ts →` the same contract (`SOURCE_ROLE_BOUNDARY`), plus `package/tool_runtime/src/tool_runtime/process/execution.process.support_public.cpp` (`CPP_AMBIGUOUS_SYMBOL run_platform`). **No new ChatGPT Web owner findings** in either gate; these unrelated foreign signatures were reported to prime for independent ownership review. Do not attribute concurrent root movement to this worker.

## Final testing

| Validation | Factual result |
| --- | --- |
| `npm run typecheck` in `plugins/chatgpt-web` | **PASS** |
| `npm run build` | **PASS**; 54 TypeScript runtime modules + Node/Chrome build; existing ignored `dist` regenerated, no source/generated file committed |
| `npm run check:source` | **PASS**, TypeScript-only ESM source |
| Group 1 focused COS session, Responses, Control, CLI contracts | **44 PASS / 0 FAIL** |
| Group 2 focused `plugin-owner`, `source-owner-contracts`, gateway, COS session, setup connection and error boundary | **21 PASS / 0 FAIL** |
| `npm test` (full package suite, which also rebuilds via `pretest`) | **257 PASS / 1 FAIL**, 258 total, matching prior owner's established unchanged baseline |
| Root `npm run verify:quick` | **17/17 PASS**, including **37/37 guardrail regression tests** |
| `git diff --check -- plugins/chatgpt-web` | **PASS** |

**The one known full-suite failure was not changed or hidden:** `tests/capability-map.test.ts` asserts a fixed list without `uninstall`, while existing manifest `plugin.json` advertises `uninstall` as an additional operation. The source test/manifest were already mismatched before Wave 3; neither was edited. This is not a regression from the worker's two accepted changes.

## BLOCKED_RISK / changes explicitly not attempted

- `scripts/smoke-engine.ts`, other CLI source identities (`cos-cli.ts`, `owned-cli.ts`, `setup-cli.ts`), `setup-connection.worker.ts` and `setup-status.worker.ts`: these are executable/worker entrypoints with active source-path imports. Simply reexporting via aliases or changing suffixes would not resolve real runtime dependency; moving worker code would change the trusted process boundary.
- `cos-responses.ts → steroids-control.ts / tool-relay.ts / cos-conversations.ts`, `gateway.ts → tool-relay.ts`, `mcp-stdio.ts → relay-http.ts / normal-tool.ts`: these are genuinely stateful/authenticated browser/HTTP/SSE and tool/session orchestration owners. Their same-socket default instances and FIFO/dedup/tool barriers are exercised by native MCP, gateway and live session tests; modifying defaults or duplicating them to avoid role edges is unsafe without a coordinated design/test boundary.
- `owned-cli.public.ts → owned-mcp-http.public.ts`: independent HTTP MCP server owns its actual `createOwnedMcpHttp` Public lifecycle and original source identity; importing it via another Public remains a real composition edge. Relocating its substantial SSE/heartbeat/catalog implementation would break existing direct API/test identities or introduce another forbidden edge.
- `setup-connection.ts → tunnel.ts / secret-runtime.ts / credential.ts / prepare.ts` and `tunnel.ts → prepare.ts / secret-runtime.ts`: native credential provisioning, DPAPI persistence, tunnel alias, pinned runtime, worker FIFO/serial transition and Live Connection state are shared trusted operations. `setup-panel.ts` is specifically **frozen**, and no alternate path or callback injection was introduced to bypass its dynamic setup imports.
- `panel/embedded.ts → foreign Desktop language Public`: cross-owner DOM localization and observers; reproducing or locally importing a private helper would change browser lifecycle. `src/setup-panel.ts` and `src/platform-open.ts` frozen by prime; source CSS/scroll, Chrome DOM, extension manifest/vendor, tests, checker and Linux files not modified.

**Accepted worker-only changed files (unique):** `src/cos-session.ts`, `src/cos-cli.public.ts`, `src/cli.ts`, `src/plugin.public.ts`, `src/index.ts`. **Reverted trials:** none. **Only additional authored artifact:** `docs/include-import-cleanup/wave3_results_chatgpt_web_worker.md`. The original huge worktree and independent prime edits remain untouched. All production changes above are composed using one implementation per responsibility, not duplicate leaf implementations or artificial role names.
