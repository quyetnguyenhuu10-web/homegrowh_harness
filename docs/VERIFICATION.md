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
| `npm run verify` | Fast architecture, manifest, config, secret checks **plus negative tests** |
| `npm run verify:semantic` | Fast gates + typechecks and maintained cross-layer contract tests |
| `npm run verify:full` | Fast checks + TypeScript + Host/TUI regression suites |
| `npm run verify:native` | Runs non-stress CTest tests in the existing `build/` tree |
| `npm test` | Unit/negative tests of the guardrail implementations |
| `npm run check:architecture` | Dependency ownership rules only |
| `npm run check:contracts` | Manifest/config rules only |
| `npm run check:security` | Source/secret detection only |
| `npm run lint:ts` | Type-aware Oxlint/tsgolint. Rejects any new diagnostic relative to the reviewed debt snapshot |
| `npm run lint` | TypeScript + changed C++ Clang-Tidy + changed C++ format (strict, aggregates all failures) |
| `npm run lint:all` | Strict unbaselined audit of all TS and C++; intentionally red while technical debt remains, but still runs every checker |
| `npm run lint:ts:syntax` | Syntax-only Oxlint with the same new-diagnostic gate; safe for quick CI |
| `npm run lint:ts:audit` | Strict whole-code TypeScript audit; exits nonzero while any diagnostic remains |
| `npm run lint:cpp:install` | Installs pinned LLVM 21 tools into ignored `build-lint/.venv`, not system folders |
| `npm run lint:cpp:configure` | Configures Ninja `compile_commands.json` in separate ignored `build-lint/` |
| `npm run lint:cpp` / `npm run lint:cpp:all` | Strict Clang-Tidy analysis of changed / all compiled C++ translation units |
| `npm run lint:format` / `npm run lint:format:all` | Strict Clang-Format check of changed / all first-party C++ sources and headers |

`verify:semantic` and `verify:full` run the **entire maintained Host test
directory**, not a manually selected list. The obsolete pre-refactor suites
were audited and replaced or removed; `verify:full` currently passes locally
on Windows (19/19 groups). CI runs the fast checks on Windows and Linux
**and** a semantic matrix on Windows for every push/PR. Native tests have a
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

Because the pre-existing code contains lint warnings, an explicit reviewed
snapshot `scripts/quality/lint-ts-debt.json` records each existing diagnostic
by file, rule, message and normalized source line (plus count). The normal
gate *does not erase old debt*: it prints its count and fails if a new finding
appears or a repeated finding exceeds the approved count. `lint:ts:audit`
exits nonzero for **any** finding. `npm run lint:ts:baseline` is deliberately
separate from `verify`; running it rewrites debt and **must undergo code review**.
Do not regenerate debt to make failed CI green without investigating the rule.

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

- `scripts/architecture/check_lib_boundaries.mjs`: legacy C++ and TS
  cross-library include/import guard.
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
| Model selection must not change provider/credential mappings | `plugins/session-api/test/static-config.test.mjs` |
| Session request/stream/tool lifecycle | `package/sessions/tests/`, CTest |
| Event schema, IPC and six-field errors | `lib/event_port`, `lib/ipc`, `plugins/session-api/test/` |
| DB event persistence/compaction projections | `plugins/database/tests/` |
| Host event ordering/summary/context usage | `host/cli/test/` |
| TUI buffering vs application/domain state | `plugins/tui/test/` |

Review any contract change across C++/TS/wire/manifest as a single change.
Add at least one **negative** regression before changing the implementation.
Avoid regex-only checks for domain behavior. Never enable auto-fixes on CI.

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
