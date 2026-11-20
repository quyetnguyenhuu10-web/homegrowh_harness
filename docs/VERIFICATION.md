# Homegrowh Harness verification gates

**Purpose:** make the architectural invariants in [CONTRACT.md](../CONTRACT.md)
and [AGENTS.md](../AGENTS.md) executable rather than relying on code review.
Guardrails are *not* a replacement for integration tests or formal verification.

Current unresolved baseline failures and their owner migration plan are tracked
in [MAINTENANCE_BACKLOG.md](MAINTENANCE_BACKLOG.md).

## Entrypoints

Install root checker dependencies with `npm ci` (Node 24+). Existing package
dependencies are installed separately when running the extended suites.

| Command | Scope |
| --- | --- |
| `npm run gate:all` | Sequential, fail-fast aggregate: `check:source` → `verify:full` (includes quick + semantic, guardrail tests, architecture/contracts/security, SDK/typechecks and tool runtime tests) → `lint:all` (all TS/C++). Requires extended package dependencies and the configured LLVM/C++ toolchain. Does not run native CTest, Electron/e2e, Lean or release operations; run those separately with their required build/environment. Existing debt can make this gate fail. |
| `npm run verify:source` / `npm run check:source` | Strict authored production C++/TypeScript role/include/import/owner graph only; no tests, build or artifact validation. See [source gate](SOURCE_BOUNDARY_GATE.md). |
| `npm run check:source:cpp` / `npm run check:source:ts` | Language-filtered source diagnostics; full graph still discovered to prevent cross-language/owner bypass |
| `npm run verify` | Fast architecture, manifest, config, secret checks **plus negative tests** |
| `npm run verify:semantic` | Fast gates + current V2 typechecks, Session API V2 peer/IPC contracts, Host CLI V2 and TUI regression suites |
| `npm run verify:full` | Semantic gates + tool runtime tests; native Session handoff is verified separately |
| `npm run verify:native` | Runs non-stress CTest tests in the existing `build/` tree |
| `npm --prefix host/desktop run verify:events` | Desktop tool DSL/runtime + Lean differential checks, Session/PTY ACK workers, dispatcher/SQLite replay and real UI-buffer integration |
| `npm --prefix host/desktop test` | Desktop boundary, optimistic Send, streaming identity, native file lock and Session/DB/UI delivery tests |
| `npm --prefix host/desktop run smoke` | Hidden real Electron + UI-owned runtime + native Message Hub + Plugin Service startup |
| `npm --prefix plugins/chat-workspace run test:startup` | Independent lazy module/data gates, stable rows, model restore, late CSS and viewport/resize bounds in Electron |
| `npm --prefix plugins/chat-workspace run test:model-menu` | First-frame popup skeleton, late caller catalog, 1,200 choices, stable dialog/composer, empty catalog and pending cancellation in Electron |
| `npm --prefix plugins/chat-workspace run test:stream-scroll` | Streaming + manual scroll work bounds, pinned/collapsed thinking, stable Markdown blocks, bidirectional anchors and empty-context composer in Electron |
| `npm --prefix host/desktop run test:e2e` | Real Electron composer/native Session against loopback SSE; same DOM rows, spinner, pinned/unpinned streaming scroll |
| `npm --prefix host/desktop run test:terminal` | Real native PTY through shared Hub/workers to SQLite and Electron; output before/after Send, stable row/DOM, matching finish |
| `npm --prefix lib/conversation-store test` | Independent Store library: SQLite, history, PTY receipts and direct public APIs |
| `bun test plugins/chat-workspace/test/conversation-store.test.ts plugins/chat-workspace/test/history-page-size.test.ts` | Store consumer boundaries, direct library errors and byte-capped history paging (also in `verify:semantic`) |
| `npm --prefix lib/session-runtime-v2 test` | Session provider owner suite, including native tests when executable/platform requirements are met |
| `bun test plugins/chat-workspace/test/session-runtime.test.ts` | Direct Session library facade, error and owner boundaries (also in `verify:semantic`) |
| `HH_TEST_NATIVE_RUNTIME=1 bun test plugins/chat-workspace/test/session-runtime.native.test.ts` | Opt-in Windows native Session library/Hub test: shared runtime leases, owner isolation, Cancel concurrent with stream reads, resume and cleanup; PowerShell uses `$env:HH_TEST_PLUGIN_HUB="1"` |
| `npm --prefix lib/mcp-workspace run test:contracts` | Direct MCP library validation, config rollback, generation/error/cleanup contracts; no native peer required (also in `verify:semantic`) |
| `npm --prefix lib/mcp-workspace test` | Library owner tests; native HTTP/stdio transport integration now belongs to package/chat-workspace/integration-tests |
| `bun test plugins/chat-workspace/test/mcp-plugin-boundary.test.ts` | MCP public root consumer and independent provider boundaries (also in `verify:semantic`) |
| `npm --prefix lib/tool-status test` | Standalone tool projection SDK: canonical events, Execute/MCP/media/error/lifecycle, artifacts and offline packed consumer outside the repository |
| `npm --prefix lib/tool-status run verify:lean` | Separate Lean 4 proofs/reference gate; requires pinned Lean toolchain |
| `npm --prefix package/chat-workspace run test:tool-status-contract` | Exhaustive public UI renderer type + DSL coverage; no SDK dependency on React source |
| `npm --prefix lib/parse-token test` | Independent text-delta SDK: build, vendor/error/boundary tests and offline packed ESM/types/rules consumer outside the repo (also in `verify:semantic`) |
| `npm --prefix lib/parse-token run verify:lean` | Separate Lean 4 reference/proof gate over the same source rules; requires Lean on PATH |
| `npm --prefix package/conversation-timeline test` | Independent Timeline SDK: ordering/ordinals/handoff, bounded cursors, text accumulation and source-isolated offline packed ESM/types consumer |
| `npm --prefix package/chat-client test` | Headless Client SDK: viewport/Send/resync contracts and offline real-tarball ESM/types consumer without DOM/React (also in `verify:semantic`) |
| `npm --prefix package/chat-presentation-core test` | Independent headless buffers/activity/retry/image contracts; offline source-denied tarball consumer, ES2022-only NodeNext/Bundler declarations |
| `npm --prefix package/composer-selection-core test` | Independent dependent selections/restore/search; offline source-denied tarball consumer, explicit empty-catalog/cascade policy |
| `npm --prefix package/chat-ui-react test` | Independent UI SDK build, dependency boundary, real packed ESM/types/assets consumer with caller-composed ports for browser and Node SSR |
| `npm --prefix plugins/chat-workspace run test:client-sdk` | Client SDK integration: optimistic Send/Cancel, recovery, focus resync, paging, persistence and transport adapters |
| `npm --prefix plugins/chat-workspace test` | UI/application regressions with the consumer's real React peers shared across source roots |
| `npm test` | Unit/negative tests of the guardrail implementations |
| `npm run check:architecture` | Dependency ownership rules, including unconditional Host ↔ extension import/include isolation (also tests, `.mts/.cts`, type imports and public package aliases); use neutral public protocol/API packages and invoke/IPC |
| `npm run check:contracts` | Manifest/config rules only |
| `npm run check:security` | Source/secret detection only |
| `npm run lint:ts` | Type-aware Oxlint/tsgolint. Rejects any diagnostic (the TypeScript debt baseline is empty) |
| `npm run lint` | TypeScript + changed C++ Clang-Tidy + changed C++ format (strict, aggregates all failures) |
| `npm run lint:all` | Strict unbaselined audit of all TS and C++; intentionally red while technical debt remains, but still runs every checker |
| `npm run lint:ts:syntax` | Syntax-only Oxlint with the same new-diagnostic gate; safe for quick CI |
| `npm run lint:ts:audit` | Strict whole-code TypeScript audit; exits nonzero while any diagnostic remains |
| `npm run lint:cpp:install` | Installs pinned LLVM 21 tools into ignored `build-lint/.venv`, not system folders |
| `npm run lint:cpp:configure` | Configures Ninja `compile_commands.json` in separate ignored `build-lint/` |
| `npm run lint:cpp` / `npm run lint:cpp:all` | Strict Clang-Tidy analysis of changed / all compiled C++ translation units |
| `npm run lint:format` / `npm run lint:format:all` | Strict Clang-Format check of changed / all first-party C++ sources and headers |

`verify:semantic` and `verify:full` run the **entire Host CLI V2 test directory**,
not a manually selected list. Their TypeScript checks
use each current package's own TypeScript compiler, rather than the removed
Host CLI V1 installation. Session API V2's deterministic peer contract test
runs without a native executable; native handoff tests stay outside the semantic
gate. MCP Workspace is independently installed with `npm ci --prefix
lib/mcp-workspace`; semantic verification typechecks/builds it, exercises
its direct and Loader contracts and checks the consumer boundary. Its native
HTTP/stdio owner suite remains a separate gate. CI runs fast checks on Windows and Linux **and** a semantic matrix on
Windows for every push/PR. Native tests have a
separate manual workflow while CMake dependencies and long-running sandbox
tests are stabilized. The earlier `ipc_protocol_test` timeout no longer
reproduces locally after rebuilding and removing a blocking test-only flush;
see `docs/MAINTENANCE_BACKLOG.md` for the evidence and remaining uncertainty.

## Lint implementation and semantics

`npm ci` installs pinned `oxlint` and `oxlint-tsgolint` from the root
`package-lock.json`. Config is `.oxlintrc.json`: correctness is an error,
suspicious rules and unsafe type operations are reported, and Promise rules
are checked against the TypeScript 7 type system. The Go backend is run **one
package at a time**, with one thread and bounded memory; `.mjs`/untyped test
groups use syntax-only checks to avoid meaningless unsafe-any warnings. The
root `tests/` folder is also checked for syntax.

The reviewed snapshot `scripts/quality/lint-ts-debt.json` is retained for the
regression gate, but its entries are now empty after resolving all previous
TypeScript lint diagnostics. Both `lint:ts` and `lint:ts:audit` fail on **any**
finding. `npm run lint:ts:baseline` remains separate from `verify` and requires
code review; never regenerate debt to hide a failed lint check.

`scripts/quality/cpp_tools.mjs` runs Clang-Format and Clang-Tidy using pinned
LLVM 21 from a local Python venv (`scripts/quality/clang-requirements.txt`).
On Windows it finds VS developer tools automatically for a separate Ninja
compilation database, so it never reconfigures the user's `build/` Release
tree. `lint:cpp` only passes source files from the active platform that appear
in that database; it does **not** scan Linux `.cpp` on Windows or vice versa.
No formatter writes files automatically. Clang-Tidy uses warnings-as-errors
and `.clang-tidy` checks static analyzer, bugprone, performance and CERT
issues. `bugprone-unchecked-optional-access` is excluded because the project
models mutually exclusive value/error via `Result<T>` and the checker cannot
prove its `operator bool` invariant; real result correctness belongs in
contract tests. Native lint is **not** baselined: existing diagnostics remain
CI failures until investigated and fixed.

The GitHub workflow runs syntax/architecture checks on Windows/Linux,
type-aware semantic checks on Windows, and Clang format/tidy checks on changed
first-party C++ files on Windows/Linux. The full native test matrix remains
explicitly manual. For PRs, C++ changes are compared with the target branch;
for local checks, with the working-tree HEAD; files on the other platform are
filtered by `compile_commands.json`. Fresh-build CI runs have not yet been
verified remotely.

An optional local pre-commit hook is provided. Enable it explicitly with
`git config core.hooksPath .githooks`. On POSIX systems first run
`chmod +x .githooks/pre-commit`. The repository does not change your
local Git settings automatically.

## Rule ownership

- `scripts/architecture/check_lib_boundaries.mjs`: C++ and TS
  cross-library include/import guard (retained for the independent-lib contract).
- `scripts/architecture/check_ownership.mjs`: parser-based TypeScript/JS
  imports and CMake direct library links. No library may depend on another
  library or a host/plugin/session module. UI may not depend on Host, Session
  or database/service plugins. Native Session may not depend on Host/plugins.
  Cross-layer integration **tests** are intentionally exempt from upper-layer
  import bans, but production sources are not exempt.
- `scripts/contracts/check_manifests.mjs`: JSON Schema 2020-12 validation,
  unique plugin/API IDs, `get_error` envelope and entry-path containment.
- `scripts/contracts/check_config.mjs`: model uniqueness, active model,
  context/compaction bounds, runtime modes and valid JSON/TOML.
  `credential_id` is **opaque**: it may be reused, need not match provider,
  and is never rewritten by validation. Keys are not read from the OS.
- `scripts/quality/check_secrets.mjs`: tracked and unignored working files;
  reports path, line and detection type, **never** token values. It uses
  high-confidence signatures, not a comprehensive credential leak detector.
- `scripts/verification/test/guardrails.test.mjs`: deliberately introduces
  incorrect imports/links/manifests/config/secrets to prove failure detection.

## Semantic testing

Static dependency checks cannot prove event ordering, Session checkpoint
mathematics, cancellation, IPC protocol or HHError cause propagation. Such
properties belong in **executable tests**, close to their owners:

| Contract | Owning regression suite |
| --- | --- |
| Session API V2 IPC peer identity, malformed ready and original error propagation | `lib/session-runtime-v2/tests/runtime-peer.test.mjs` |
| Native Session request/stream/tool lifecycle | `package/sessions_v2/tests/`, CTest |
| Real Session IPC approval of read/Shell, native request ABI and tool-error cleanup | `lib/session-runtime-v2/tests/native-tool-approval.test.mjs` |
| Event schema, addressed binary IPC and six-field errors | `lib/event_port`, `lib/message_hub`, `package/error_contract`, `lib/session-runtime-v2/tests/` |
| DB event persistence/compaction projections | `lib/conversation-store/tests/` |
| Host event ordering/summary/context usage | `host/cliV2/test/` |
| TUI buffering vs application/domain state | `plugins/tui/test/` |

Review any contract change across C++/TS/wire/manifest as a single change.
Add at least one **negative** regression before changing the implementation.
Avoid regex-only checks for domain behavior. Never enable auto-fixes on CI.

On Windows, run the real tool-approval regression after building the native
executable and the independent Session Runtime V2 provider. Set `HH_TEST_NATIVE_TOOL_APPROVAL=1`,
then run `node --test tests/native-tool-approval.test.mjs` from
`lib/session-runtime-v2`. It uses loopback SSE, a unique
synthetic credential and a temporary workspace, and removes its resources.
Run it outside an enclosing filesystem sandbox so the fixture can exercise
Windows credentials and native PSEC. Rebuild native dependents together after
changing C++ request layouts; relinking a mixture of old and new objects can
crash before the tool process is launched.

## Adoption / safety

1. Run `npm run verify` locally, then relevant owner tests.
2. Run `npm run verify:full` before merging TypeScript/Host changes.
3. Use `npm run verify:native` only after a proper CMake build with
   `HH_BUILD_TESTS=ON`; it intentionally does not reconfigure or rebuild.
4. Investigate failed tests and fix the cause; **do not** record arbitrary
   suppressions or alter the checker to manufacture PASS.
5. Keep `configs/settings.toml` changes reviewable: only `active_model`
   should change when switching models. The OS credential store is a separate
   mapping of signature to key.

Security note: OS-specific filesystem ACL, process credentials, system
clipboard and secrets are **never modified** by these checkers. Do not put
API keys into CLI arguments; command-line secrets can be exposed in process
list/history even if the OS stores them securely after startup.

## Native File Lock / File Change Ledger SDKs

Run each producer independently with npm:

```sh
npm --prefix package/native-file-lock run typecheck
npm --prefix package/native-file-lock test
npm --prefix package/file-change-ledger run typecheck
npm --prefix package/file-change-ledger test
```

Both suites pack and install a real tarball offline with an empty cache. Fixtures
stay inside the SDK project in ignored `.test-artifacts/` and are cleaned after
tests. Permission-restricted consumers cannot read repository source. Public types
are checked in NodeNext and Bundler using ES2022 without Node/DOM typings.

Quick includes source and integration boundaries. Semantic additionally runs both
SDK lifecycles and native File Lock / File Change / Undo owner regressions. CLI
native tests honor the existing `HH_EXECUTABLE_DIR` build/installation override.
Do not skip native checks or force peer dependencies to obtain PASS.

See [SDK integration boundaries](FILE_LOCK_LEDGER_SDK_INTEGRATION.md).
