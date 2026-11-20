# Wave 4 — ChatGPT Web additional worker (worker 9)

## Result and attribution

**Two further genuine direct import-role findings removed by this worker**, in two validated groups. No new narrow direct diagnostics anywhere in the worktree and no new strict diagnostics owned by `plugins/chatgpt-web` at the checked checkpoint. The already accepted prime change to the bounded localhost HTTP relay contributes **one separate** removal; it is not counted as this worker's work.

Immutable frozen inputs: `.verify-audit/include-import-only-baseline-20261107-wave4.json` (**323** direct, **26** naming/pair, **2** cycles, **247** blockers; **24** direct ChatGPT Web owner) and `.verify-audit/include-import-strict-baseline-20261107-wave4.json` (**1193** strict, **42** ChatGPT Web diagnostics). No checker, tests, baselines, browser session/process, CLI manifest, account, Linux, or other owner's source was changed.

At final inspected checkpoint, narrow ChatGPT Web owner had **21 direct** findings, down from frozen **24**: one previously retained prime relay fix and two accepted changes here. Strict ChatGPT Web owner had **38** diagnostics, down from frozen **42**: two removed by this worker, one removed by prime's relay change, and one independently removed concurrent `scripts/build.ts` unresolved typography source reference. Do not attribute that fourth strict removal to this worker.

## Accepted group 1: pinned engine preflight shared between the installers

Files: `src/engine-source.shared_leaf.ts` (added), `src/prepare.ts`, `src/tunnel.ts`. The existing `src/config.shared_leaf.ts` external export identity remains unchanged.

Engine installation and tunnel installation both require the exact Git commit (`cdfceafd51df9ab6f19818c145eac5a99c593a3d`), the private profile path and Bun resolution. Previously `tunnel.ts` imported the whole `prepare.ts` executable/installer implementation merely to use `ENGINE_PATH`, `PROFILE_PATH`, `runtime` and `verifySource`. That made a tunnel primitive import another leaf that also performs installation and credential setup.

The canonical `engine-source.shared_leaf.ts` now owns the shared deterministic primitives: `enginePaths(home)`, `resolveEngineRuntime(home, profile)`, bounded stdout/stderr command capture, pinned commit and **read-only** `verifyPinnedSource(enginePath, pinnedCommit)`. It imports only Node built-ins. Both original operations pass their existing `DEFAULT_HOME`; `prepare.ts` retains its public names and install/login CLI path, and `tunnel.ts` retains its tunnel client CLI/connection/status/stop/secret behavior. No duplicate path literals or new shared-leaf→shared-leaf imports. Shared-leaf annotation explains its justification and rejected alternatives.

Removed frozen signature: `SOURCE_ROLE_BOUNDARY`, `plugins/chatgpt-web/src/tunnel.ts → plugins/chatgpt-web/src/prepare.ts`, specifier `./prepare.ts`, kind `import`. No new literal direct or owner strict signature from the change. Source identity check for `config.shared_leaf.ts` (**exact export keys**) passed after refining path creation into the primitive instead of adding config exports.

## Accepted group 2: COS Control authority chosen by the Public CLI

Files: `src/cos-responses.ts`, `src/cos-cli.public.ts`.

Previously the COS provider's private `CosResponses` constructor chose the live `steroidsControl` singleton implicitly. The Public `runCosCli()` operation already selects session/port and handles the COS delivery transport; it now also constructs `new CosResponses({ cos: steroidsControl })` and passes the model to `createCosGateway()`. The independently owned browser CLI already supplied its actual `OwnedWebControl` object, so the provider no longer imports a second live Control implementation. `CosResponses` and `createCosGateway` now reject a missing transport explicitly. All repository production callers and focused tests use a concrete transport, preserving request correlation, streaming, token matching, native MCP, pending tools and compaction sequence.

Removed frozen signature: `SOURCE_ROLE_BOUNDARY`, `plugins/chatgpt-web/src/cos-responses.ts → plugins/chatgpt-web/src/steroids-control.ts`, specifier `./steroids-control.ts`, kind `import`. No new literal direct or owner strict signature.

## Validation

| Check | Result |
| --- | --- |
| `npm --prefix plugins/chatgpt-web run typecheck` | PASS |
| `npm --prefix plugins/chatgpt-web run build` | PASS, 56 TypeScript runtime modules |
| `npm --prefix plugins/chatgpt-web run check:source` | PASS |
| Root `npm run verify:quick` | **17/17 PASS**, guardrail regression **28/28 PASS** |
| COS Responses, COS Session, owned Control focused tests | **71 PASS / 0 FAIL** |
| Setup, privacy, source identities, plugin owner and TypeScript build focused tests | **31 PASS / 0 FAIL** |
| `npm --prefix plugins/chatgpt-web test` | **256 PASS / 2 FAIL**, 258 total; both failing tests' sources/manifest/model limits untouched by this worker |
| `git diff --check -- plugins/chatgpt-web` | PASS |
| Frozen narrow multiset `[rule,file,data.target,data.specifier,data.kind,data.reason]` | **zero NEW globally**; owner 24→21 |
| Frozen strict multiset `[rule,file,data]` | **zero NEW owned by ChatGPT Web**; owner 42→38 |

Full package suite failures were `capability-map.test.ts` (existing plugin manifest includes `uninstall`, fixed expected list excludes it) and `process-buffer.test.ts` (expected `context_limit=500000`, current exposed value `9007199254740991` after independent context-limit policy work). This worker did not touch manifest, model catalog, those tests, or their expected values; neither failure appears in the affected focused suites. Full package suite therefore cannot be claimed green.

The full strict gate had **11 NEW global** signatures at the last comparison, all from concurrently edited other owners: four in `package/sessions_v2/src/tool/terminal/io.cpp` and seven in `plugins/native-mcp/src/visual_session.*`/`computer_use_resident.public.cpp`; none from ChatGPT Web. These were reported to prime for those owners to resolve. Root totals and foreign diagnostics can move while disjoint workers edit in the same worktree. No foreign source was changed here.

## Remaining owner violations / risk

Twenty-one frozen direct ChatGPT Web edges remain. The current `cos-responses.ts → tool-relay.ts/cos-conversations.ts`, `gateway.ts → tool-relay.ts` and `mcp-stdio.ts → normal-tool.ts` connections own real relay/streaming/normal-mode defaults; removing them without moving the actual lifecycle into a coordinated Public owner and retaining all existing test call patterns would break active SSE, tool ordering or source identity. `setup-connection.ts` owns real tunnel/secret/credential/engine fallback sequencing, and its worker + panel paths are independently loaded entrypoints. The CLI→Public, `owned-mcp-http` compatibility, smoke script and desktop protocol language imports are retained where the established executable/facade contract requires them. No role suffix rename, false reexport, hidden runtime import, duplicated credential implementation or insecure fallback was introduced to make the counter smaller.

Handoff: worker 9 contributes exactly **two** genuine removals to the 100-findings target; combine with prime's separately accepted ChatGPT Web relay removal only once.
